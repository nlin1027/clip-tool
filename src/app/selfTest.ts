/**
 * The app's side of `npm run verify-app`: drives the real window, tray process and recorder inside a
 * temporary folder, and writes what it found to `report.txt` there.
 */
import { BrowserWindow, app } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { Library } from "../library/library";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { PROBE_ARGS, summarise } from "../recorder/probe";
import { Controller, RESET_NOTICE } from "./controller";
import { listProcesses, processTable, reporter, sleep, until } from "./selfTestKit";
import { runLibraryChecks } from "./selfTestLibrary";

export type { ProcessRow } from "./selfTestKit";

export interface SelfTestContext {
  dir: string;
  controller: Controller;
  library: Library;
  /** Answers for the delete confirmation, which the self-test replaces. */
  dialogs: { confirmDelete: boolean; asked: number };
  ready: Promise<void>;
  loginCalls: boolean[];
  openWindow(): BrowserWindow;
  quit(code: number): void;
}

export async function runSelfTest(t: SelfTestContext): Promise<void> {
  const say = reporter(t.dir);
  let failures = 0;
  const check = (ok: boolean, text: string) => {
    say(`${ok ? "PASS" : "FAIL"}  ${text}`);
    if (!ok) failures++;
  };
  const watchdog = setTimeout(() => {
    say("FAIL  the self-test took longer than 10 minutes");
    t.quit(1);
  }, 600000);
  const status = () => t.controller.view().status;
  const recording = (seconds = 0) => until(`recording with ${seconds} s buffered`, 90000, () => {
    const s = status();
    if (s.state === "failed") throw new Error(`recording failed: ${s.detail}`);
    return s.state === "recording" && s.bufferedSeconds >= seconds;
  });

  try {
    await t.ready;
    const first = t.controller.view();
    say(`encoders: ${first.encoders.map((e) => e.label).join("; ")}`);
    say(`monitors: ${first.monitors.map((m) => m.label).join("; ")}`);
    say(`microphones listed: ${first.microphones.length - 2} (none is recorded)`);
    first.warnings.forEach((w) => say(`warning shown: ${w}`));
    check(first.settings.clipSeconds === 15 && first.settings.microphone === null, "the test settings were loaded");
    check(first.hotkeyProblem === null, `hotkey ${first.settings.hotkey} registered`);
    await recording(2);
    check(true, "recording started on launch");

    const window = t.openWindow();
    const run = <T>(script: string): Promise<T> => window.webContents.executeJavaScript(script) as Promise<T>;
    await until("the window to show the settings", 30000, async () =>
      !window.webContents.isLoading() && window.isVisible() && (await run<boolean>('document.body.dataset.ready === "true"')));
    await run('document.getElementById("tabSettings").click()');
    await sleep(1500);
    const shots = path.join(ROOT, "logs", "verify-app");
    mkdirSync(shots, { recursive: true });
    const screenshot = await window.webContents.capturePage();
    writeFileSync(path.join(shots, "ui.png"), screenshot.toPNG());
    check(!screenshot.isEmpty(), `UI screenshot written to ${path.join(shots, "ui.png")}`);

    check(await run('typeof require === "undefined" && typeof process === "undefined"'), "the page has no Node access");
    check((await run('fetch("https://example.invalid/").then(() => "allowed", () => "blocked")')) === "blocked",
      "the page cannot make network requests");
    const refused = await run<{ ok: boolean }>('window.clipApi.updateSettings({ clipsFolder: "C:\\\\Windows" })');
    check(!refused.ok, "the page cannot set the clips folder directly");

    const changed = await run<{ ok: boolean; error?: string }>("window.clipApi.updateSettings({ fps: 60 })");
    check(changed.ok, `changed the frame rate to 60 through the window${changed.error ? `: ${changed.error}` : ""}`);
    check(t.controller.view().notices.some((n) => n.text === RESET_NOTICE), "the buffer reset is announced");
    const saved = JSON.parse(readFileSync(path.join(t.dir, "userData", "settings.json"), "utf8"));
    check(saved.fps === 60, "the change is in settings.json");

    await run("window.clipApi.updateSettings({ startWithWindows: true })");
    await run("window.clipApi.updateSettings({ startWithWindows: false })");
    check(t.loginCalls.join() === "true,false", "start with Windows was requested (stubbed: no real startup entry is touched)");

    await recording(17);
    // The new clip must turn up in the grid by itself.
    await run('document.getElementById("tabLibrary").click()');
    const reply = await run<{ ok: boolean; path?: string; error?: string }>("window.clipApi.saveClip()");
    const clips = path.join(t.dir, "clips");
    check(reply.ok && !!reply.path?.startsWith(clips), `saved a clip${reply.error ? `: ${reply.error}` : ""}`);
    if (reply.path) {
      const video = summarise(runTool(locateTool("ffprobe"), [...PROBE_ARGS, reply.path]));
      say(`clip: ${video.codec} ${video.width}x${video.height}, ${video.frameRate.toFixed(2)} fps, ${video.duration.toFixed(2)} s`);
      check(video.codec === "h264" && Math.abs(video.frameRate - 60) < 2, "the clip is H.264 at 60 fps");
      check(video.duration >= 13.5 && video.duration <= 17, "the clip is about 15 s long");
    }

    try {
      await runLibraryChecks(t, window, reply.path, check, say);
    } catch (e) {
      // The rest of the self-test is still worth running.
      check(false, `clip library: ${(e as Error).stack}`);
      window.setAlwaysOnTop(false);
    }

    say("\nprocesses with the window open:");
    say(processTable(await listProcesses(process.pid, 5)));

    const closed = new Promise<void>((r) => window.once("closed", () => r()));
    window.close();
    await closed;
    await sleep(10000);
    const metrics = app.getAppMetrics();
    say(`\nElectron's own process list after closing: ${metrics.map((m) => `${m.type}${m.name ? ` (${m.name})` : ""}`).join(", ")}`);
    check(window.isDestroyed() && !metrics.some((m) => m.type === "Tab"), "closing the window left no renderer process");
    const activity = t.library.activity;
    check(!t.library.isOpen && !activity.watching && !activity.thumbnails && activity.streams === 0,
      "closing the window stopped the folder watcher, thumbnail jobs and media streams");
    const rows = await listProcesses(process.pid, 10);
    say("processes with the window closed, while recording:");
    say(processTable(rows));
    check(rows.some((r) => r.name === "ffmpeg.exe") && rows.some((r) => r.name === "audio-helper.exe"),
      "FFmpeg and the audio helper are running");
    check(rows.filter((r) => r.name === "ffmpeg.exe").length === 1 && !rows.some((r) => r.name === "ffprobe.exe"),
      "only the recorder's FFmpeg runs: no library jobs");
    check(!rows.some((r) => r.name === "powershell.exe"), "no PowerShell helper stays running");
    check(status().state === "recording", "still recording with the window closed");
    writeFileSync(path.join(t.dir, "pids.json"), JSON.stringify(rows.map((r) => ({ pid: r.pid, name: r.name }))));
  } catch (e) {
    check(false, `self-test: ${(e as Error).stack}`);
  }
  clearTimeout(watchdog);
  t.quit(failures ? 1 : 0);
}

/** Records until the launcher kills this process, to show that nothing it started survives. */
export async function runOrphanTarget(t: SelfTestContext): Promise<void> {
  const say = reporter(t.dir);
  try {
    await t.ready;
    await until("recording", 90000, () => t.controller.view().status.segments >= 3);
    writeFileSync(path.join(t.dir, "recording.json"), JSON.stringify({ pid: process.pid }));
    await sleep(120000);
    say("FAIL  the launcher never ended the orphan target");
  } catch (e) {
    say(`FAIL  orphan target: ${(e as Error).message}`);
  }
  t.quit(1);
}
