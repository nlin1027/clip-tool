/**
 * The clip library part of `npm run verify-app`: the real window against test clips in a temporary
 * folder. Deleting goes to a stub folder, not to the Recycle Bin, and the confirmation is answered by
 * the test, so neither Windows' Recycle Bin nor the dialog is exercised here.
 */
import { app, BrowserWindow } from "electron";
import { ChildProcess, spawn } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import * as path from "node:path";
import type { DeleteReply, LibraryView, RenameReply } from "../ipc/contract";
import { ROOT } from "../recorder/ffmpeg";
import type { SelfTestContext } from "./selfTest";
import { listProcesses, processTable, reporter, sleep, TEST_CLIPS, until } from "./selfTestKit";

type Check = (ok: boolean, text: string) => void;
type Say = (line: string) => void;

interface PlayerState {
  ready: number;
  time: number;
  duration: number;
  width: number;
  paused: boolean;
  name: string;
  error: string;
  total: number;
  dropped: number;
}

function driver(window: BrowserWindow) {
  const run = <T>(script: string): Promise<T> => window.webContents.executeJavaScript(script) as Promise<T>;
  const q = (value: unknown) => JSON.stringify(value);
  const card = (name: string) => `Array.from(document.querySelectorAll("#grid .card")).find((c) => c.dataset.name === ${q(name)})`;
  return {
    run,
    list: () => run<LibraryView>('window.clipApi.listClips("")'),
    names: () => run<string[]>('Array.from(document.querySelectorAll("#grid .card"), (c) => c.dataset.name)'),
    search: (text: string) => run<void>(
      `(() => { const s = document.getElementById("search"); s.value = ${q(text)}; s.dispatchEvent(new Event("input")); })()`),
    card: (name: string) => run<{ id: string; state: string; picture: number; duration: string } | null>(
      `(() => { const c = ${card(name)}; if (!c) return null; const i = c.querySelector("img");
        return { id: c.dataset.id, state: c.dataset.state, picture: i.getAttribute("src") && i.complete ? i.naturalWidth : 0,
          duration: c.querySelector(".duration").textContent }; })()`),
    play: (name: string) => run<void>(
      `(() => { const v = document.getElementById("video"); v.muted = true; ${card(name)}.querySelector(".thumb").click(); })()`),
    player: () => run<PlayerState>(
      `(() => { const v = document.getElementById("video"), e = document.getElementById("playerError"), p = v.getVideoPlaybackQuality();
        return { ready: v.readyState, time: v.currentTime, duration: v.duration, width: v.videoWidth, paused: v.paused,
          name: document.getElementById("playerName").textContent, error: e.hidden ? "" : e.textContent,
          total: p.totalVideoFrames, dropped: p.droppedVideoFrames }; })()`),
    seek: (seconds: number) => run<number>(
      `new Promise((resolve, reject) => { const v = document.getElementById("video"); const began = performance.now();
        const limit = setTimeout(() => reject(new Error("seek timed out")), 10000);
        v.addEventListener("seeked", () => { clearTimeout(limit); resolve(performance.now() - began); }, { once: true });
        v.currentTime = ${seconds}; })`),
    typeName: (name: string, title: string) => run<void>(
      `(() => { const c = ${card(name)}; c.querySelector("button.rename").click(); const i = c.querySelector("input");
        i.value = ${q(title)}; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`),
    rename: (id: string, title: string) => run<RenameReply>(`window.clipApi.renameClip(${q(id)}, ${q(title)})`),
    remove: (id: string) => run<DeleteReply>(`window.clipApi.deleteClip(${q(id)})`),
  };
}

type Driver = ReturnType<typeof driver>;

/** Playing and moving on. */
async function playing(d: Driver, what: string, after = 0.5): Promise<PlayerState> {
  let state = await d.player();
  await until(`${what} to play`, 20000, async () => {
    state = await d.player();
    if (state.error) throw new Error(`${what}: ${state.error}`);
    return state.ready >= 2 && !state.paused && state.time > after;
  });
  return state;
}

/** Opens a file so that others may read it but neither rename nor delete it, as many programs do. */
function lockFile(file: string): Promise<{ release(): Promise<void> }> {
  const script = "$f = [IO.File]::Open($env:CLIP_TO_LOCK, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('locked'); " +
    "[void][Console]::In.ReadLine(); $f.Close()";
  const child: ChildProcess = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: { ...process.env, CLIP_TO_LOCK: file },
  });
  const exited = new Promise<void>((r) => child.once("close", () => r()));
  return new Promise((resolve, reject) => {
    const limit = setTimeout(() => {
      child.kill();
      reject(new Error("could not lock the test file"));
    }, 30000);
    child.stdout!.on("data", (data) => {
      if (!String(data).includes("locked")) return;
      clearTimeout(limit);
      resolve({
        async release() {
          child.stdin!.end("\n");
          const kill = setTimeout(() => child.kill(), 10000);
          await exited;
          clearTimeout(kill);
        },
      });
    });
    child.once("error", reject);
  });
}

export async function runLibraryChecks(
  t: SelfTestContext, window: BrowserWindow, savedPath: string | undefined, check: Check, say: Say,
): Promise<void> {
  const d = driver(window);
  const clips = path.join(t.dir, "clips");
  const at = (title: string) => path.join(clips, `${title}.mp4`);
  const onDisk = () => readdirSync(clips, { withFileTypes: true }).filter((e) => e.isFile() && /\.mp4$/i.test(e.name)).map((e) => e.name);
  const shows = (title: string, ms = 15000) => until(`"${title}" in the grid`, ms, async () => (await d.card(title)) !== null);

  say("\nclip library:");
  // Chromium stops presenting video in a covered window. This does not take the focus.
  window.setAlwaysOnTop(true);
  window.moveTop();

  if (savedPath) {
    const saved = path.basename(savedPath).slice(0, -4);
    await shows(saved);
    check((await d.names())[0] === saved, "the clip just saved appeared first in the grid without a refresh");
  }

  const view = await d.list();
  check(view.total === onDisk().length && view.problem === null, `the library lists all ${onDisk().length} clips (${view.total}); a folder named .mp4 is ignored`);
  check(view.clips.every((c, i) => i === 0 || view.clips[i - 1].modified >= c.modified), "newest first");
  check(!JSON.stringify(view).toLowerCase().includes(path.basename(t.dir).toLowerCase()), "no file path is sent to the window");
  const shown = (await d.names()).length;
  check(shown > 0 && shown < view.total, `only part of the grid is built at first (${shown} cards of ${view.total})`);

  const began = Date.now();
  await d.search("big 1080");
  await until("the search result", 10000, async () => (await d.names()).join() === TEST_CLIPS.big);
  await until("the 1080p thumbnail", 30000, async () => {
    const c = await d.card(TEST_CLIPS.big);
    return !!c && c.state === "ready" && c.picture > 0;
  });
  const big = (await d.card(TEST_CLIPS.big))!;
  check(big.picture === 320 && big.duration === "0:12", `search, thumbnail (${big.picture} px wide) and duration (${big.duration}) after ${Date.now() - began} ms, while recording`);
  const lazy = (await d.list()).clips.filter((c) => c.state === "ready").length;
  check(lazy < view.total, `thumbnails are made lazily (${lazy} of ${view.total} so far)`);

  for (const title of [TEST_CLIPS.corrupt, TEST_CLIPS.half]) {
    await d.search(title);
    await until(`"${title}" to be marked unreadable`, 90000, async () => (await d.card(title))?.state === "unreadable");
    check(true, `"${title}" is shown as unreadable and does not break the grid`);
  }
  await d.search("filler");
  await until("150 search results", 10000, async () =>
    (await d.run<string>('document.getElementById("libraryCount").textContent')) === `${TEST_CLIPS.fillers} of ${view.total} clips`);
  check(true, "search counts all matches");

  await d.search("");
  await sleep(6000);
  const shot = path.join(ROOT, "logs", "verify-app", "library.png");
  mkdirSync(path.dirname(shot), { recursive: true });
  const image = await window.webContents.capturePage();
  writeFileSync(shot, image.toPNG());
  check(!image.isEmpty(), `library screenshot written to ${shot}`);

  const partialBefore = t.library.media.stats.partial;
  await d.search(TEST_CLIPS.big);
  await shows(TEST_CLIPS.big);
  await d.play(TEST_CLIPS.big);
  const first = await playing(d, "the 1080p60 clip", 1);
  check(first.width === 1920 && Math.abs(first.duration - TEST_CLIPS.bigSeconds) < 0.5, `the 1080p60 clip plays in the window (${first.width} wide, ${first.duration.toFixed(2)} s)`);
  const forward = await d.seek(9);
  const afterForward = await playing(d, "playback after seeking forward", 9.2);
  const backward = await d.seek(2);
  const afterBackward = await playing(d, "playback after seeking back", 2.2);
  check(afterForward.time >= 9 && afterBackward.time < 8, `seeking works (forward ${forward.toFixed(0)} ms, back ${backward.toFixed(0)} ms)`);
  check(t.library.media.stats.partial > partialBefore, `media was served in ranges (${t.library.media.stats.partial - partialBefore} partial responses)`);

  if (savedPath) {
    const saved = path.basename(savedPath).slice(0, -4);
    await d.search(saved);
    await shows(saved);
    await d.play(saved);
    const state = await playing(d, "the saved clip", 1);
    check(state.width > 0, `the clip recorded by the app plays in the window (${state.width} wide, ${state.duration.toFixed(2)} s)`);
  }

  // Renaming, starting with the clip that is playing.
  await d.search("1080");
  await shows(TEST_CLIPS.big);
  await d.play(TEST_CLIPS.big);
  await playing(d, "the clip to rename", 1);
  const id = (await d.card(TEST_CLIPS.big))!.id;
  await d.typeName(TEST_CLIPS.big, "Renamed 1080");
  await until("the file to be renamed", 15000, () => existsSync(at("Renamed 1080")) && !existsSync(at(TEST_CLIPS.big)));
  await shows("Renamed 1080");
  const resumed = await playing(d, "the renamed clip", 1);
  check((await d.card("Renamed 1080"))?.id === id && resumed.name === "Renamed 1080", "renamed inline while playing; the same clip went on playing");

  const sizes = () => [statSync(at("Renamed 1080")).size, statSync(at(TEST_CLIPS.small)).size].join();
  const untouched = sizes();
  const clash = await d.rename(id, TEST_CLIPS.small);
  check(!clash.ok && /already exists/.test(clash.error ?? "") && sizes() === untouched, `renaming onto an existing clip is refused: ${clash.error}`);
  for (const bad of ["bad:name", "CON", "trailing.", "trailing ", "", "..\\escape", "x".repeat(300)]) {
    const reply = await d.rename(id, bad);
    check(!reply.ok && existsSync(at("Renamed 1080")), `invalid name ${JSON.stringify(bad.slice(0, 20))} refused: ${reply.error}`);
  }
  const caseOnly = await d.rename(id, "RENAMED 1080");
  check(caseOnly.ok && onDisk().includes("RENAMED 1080.mp4") && !onDisk().includes("Renamed 1080.mp4"), `a change of case only works${caseOnly.error ? `: ${caseOnly.error}` : ""}`);
  const forged = await d.rename("..\\..\\settings.json", "stolen");
  check(!forged.ok, "a path in place of a clip id is refused");

  await d.run('document.getElementById("playerClose").click()');
  await d.search(TEST_CLIPS.other);
  await shows(TEST_CLIPS.other);
  const otherId = (await d.card(TEST_CLIPS.other))!.id;
  const lock = await lockFile(at(TEST_CLIPS.other));
  try {
    const reply = await d.rename(otherId, "Locked target");
    check(!reply.ok && /in use/.test(reply.error ?? ""), `renaming a file another program holds gives a clear error: ${reply.error}`);
    check(existsSync(at(TEST_CLIPS.other)) && !existsSync(at("Locked target")), "the locked file is unchanged and nothing is left behind");
  } finally {
    await lock.release();
  }
  const unlocked = await d.rename(otherId, "Unlocked target");
  check(unlocked.ok && existsSync(at("Unlocked target")), `the same rename works once the file is free${unlocked.error ? `: ${unlocked.error}` : ""}`);

  // Changes made by other programs.
  await d.search("outside");
  copyFileSync(at(TEST_CLIPS.small), at("Added outside"));
  await shows("Added outside");
  check(true, "a file added outside the app appeared");
  renameSync(at("Added outside"), at("Moved outside"));
  await until("the external rename", 15000, async () => (await d.names()).join() === "Moved outside");
  check(true, "a rename outside the app appeared");
  unlinkSync(at("Moved outside"));
  await until("the external delete", 15000, async () => (await d.names()).length === 0);
  check(true, "a delete outside the app appeared");
  const count = (await d.list()).total;
  const partial = path.join(clips, `.cliptool-${"0".repeat(32)}.partial`);
  writeFileSync(partial, "unfinished");
  await sleep(1500);
  check((await d.list()).total === count, "the app's temporary files are not listed");
  unlinkSync(partial);

  // Deleting, with the stub.
  const victim = TEST_CLIPS.filler(1);
  await d.search(victim);
  await shows(victim);
  const victimId = (await d.card(victim))!.id;
  t.dialogs.confirmDelete = false;
  const kept = await d.remove(victimId);
  check(kept.ok && !kept.deleted && existsSync(at(victim)), "declining the confirmation deletes nothing");
  t.dialogs.confirmDelete = true;
  const removed = await d.remove(victimId);
  check(removed.deleted && !existsSync(at(victim)) && existsSync(path.join(t.dir, "stub-recycle-bin", `${victim}.mp4`)) && t.dialogs.asked === 2,
    "confirmed delete moved the file (to a STUB folder; the real Recycle Bin and dialog were not used)");
  await until("the deleted card to go", 10000, async () => (await d.card(victim)) === null);

  // The folder changes, disappears and comes back.
  await d.search("");
  const total = onDisk().length;
  const other = path.join(t.dir, "other-clips");
  await t.controller.setClipsFolder(other);
  await until("the empty new folder", 15000, async () => (await d.list()).total === 0 && (await d.names()).length === 0);
  check(onDisk().length === total, "changing the clips folder moved nothing");
  rmdirSync(other);
  await until("the missing folder to be reported", 20000, async () => (await d.list()).problem !== null);
  check(true, `a removed clips folder is reported: ${(await d.list()).problem}`);
  await until("the folder to be recreated", 20000, () => {
    try {
      mkdirSync(other, { recursive: true });
      copyFileSync(at(TEST_CLIPS.small), path.join(other, "Back again.mp4"));
      return true;
    } catch {
      return false; // Windows may still be removing the old one
    }
  });
  await shows("Back again", 20000);
  check(true, "the recreated folder is watched again");
  await t.controller.setClipsFolder(clips);
  await until("the original folder", 15000, async () => (await d.list()).total === total);
  window.setAlwaysOnTop(false);
}

/**
 * Measures playing a 1080p60 clip, with nothing being recorded. The launcher runs this twice: with the
 * app's Chromium switches and with Chromium's defaults.
 */
export async function runPlaybackTarget(t: SelfTestContext): Promise<void> {
  const say = reporter(t.dir);
  let failures = 0;
  const check: Check = (ok, text) => {
    say(`${ok ? "PASS" : "FAIL"}  ${text}`);
    if (!ok) failures++;
  };
  const watchdog = setTimeout(() => {
    say("FAIL  the playback measurement took longer than 3 minutes");
    t.quit(1);
  }, 180000);
  try {
    await t.ready;
    const window = t.openWindow();
    const d = driver(window);
    await until("the library", 30000, async () => !window.webContents.isLoading() && window.isVisible() &&
      (await d.card(TEST_CLIPS.big)) !== null);
    window.setAlwaysOnTop(true);
    window.moveTop();
    await sleep(5000); // the thumbnail and start-up work are over

    const measure = async (label: string) => {
      const before = await d.player();
      const began = Date.now();
      const rows = await listProcesses(process.pid, 10);
      const after = await d.player();
      const seconds = (Date.now() - began) / 1000;
      say(`\n${label}:`);
      say(processTable(rows));
      return { frames: after.total - before.total, dropped: after.dropped - before.dropped, seconds };
    };

    say(`GPU features: video_decode ${app.getGPUFeatureStatus().video_decode}, gpu_compositing ${app.getGPUFeatureStatus().gpu_compositing}`);
    await measure("window open, nothing playing");
    await d.run('document.getElementById("video").loop = true');
    await d.play(TEST_CLIPS.big);
    await playing(d, "the 1080p60 clip", 1);
    const result = await measure("window open, playing 1920x1080 at 60 fps (H.264, 8 Mbps target)");
    say(`playback: ${result.frames} frames in ${result.seconds.toFixed(1)} s (${(result.frames / result.seconds).toFixed(1)} per second), ` +
      `${result.dropped} dropped (${result.frames ? ((100 * result.dropped) / result.frames).toFixed(1) : "-"}%)`);
    check(result.frames > 0, "video frames were presented");
    const seeks: number[] = [];
    for (const to of [10, 1, 7, 3, 11]) seeks.push(await d.seek(to));
    say(`seek times: ${seeks.map((s) => `${s.toFixed(0)} ms`).join(", ")}`);
  } catch (e) {
    check(false, `playback measurement: ${(e as Error).stack}`);
  }
  clearTimeout(watchdog);
  t.quit(failures ? 1 : 0);
}
