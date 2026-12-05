/**
 * The app's side of `npm run verify-app`: drives the real window, tray process and recorder inside a
 * temporary folder, and writes what it found to `report.txt` there.
 */
import { BrowserWindow, app } from "electron";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { PROBE_ARGS, summarise } from "../recorder/probe";
import { Controller, RESET_NOTICE } from "./controller";

export interface SelfTestContext {
  dir: string;
  controller: Controller;
  ready: Promise<void>;
  loginCalls: boolean[];
  openWindow(): BrowserWindow;
  quit(code: number): void;
}

export interface ProcessRow {
  pid: number;
  name: string;
  type: string;
  workingSetMb: number;
  privateWsMb: number;
  commitMb: number;
  cpuPercentOfOneCore: number | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(what: string, ms: number, test: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

function listProcesses(rootPid: number, seconds: number): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "app-processes.ps1"),
      "-RootPid", String(rootPid), "-SampleSeconds", String(seconds), "-Json",
    ], { encoding: "utf8", timeout: 90000, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function processTable(rows: ProcessRow[]): string {
  const lines = rows.map((r) => `  ${String(r.pid).padStart(6)} ${r.name.padEnd(18)} ${r.type.padEnd(36)} ` +
    `private WS ${r.privateWsMb} MB, working set ${r.workingSetMb} MB, commit ${r.commitMb} MB, CPU ${r.cpuPercentOfOneCore}% of a core`);
  const total = (key: "privateWsMb" | "workingSetMb") => rows.reduce((s, r) => s + r[key], 0).toFixed(1);
  const cpu = rows.reduce((s, r) => s + (r.cpuPercentOfOneCore ?? 0), 0).toFixed(2);
  return `${lines.join("\n")}\n  total: ${rows.length} processes, private WS ${total("privateWsMb")} MB, ` +
    `working set ${total("workingSetMb")} MB, CPU ${cpu}% of a core`;
}

function reporter(dir: string) {
  const file = path.join(dir, "report.txt");
  return (line: string) => appendFileSync(file, `${line}\n`);
}

export async function runSelfTest(t: SelfTestContext): Promise<void> {
  const say = reporter(t.dir);
  let failures = 0;
  const check = (ok: boolean, text: string) => {
    say(`${ok ? "PASS" : "FAIL"}  ${text}`);
    if (!ok) failures++;
  };
  const watchdog = setTimeout(() => {
    say("FAIL  the self-test took longer than 6 minutes");
    t.quit(1);
  }, 360000);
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
    const reply = await run<{ ok: boolean; path?: string; error?: string }>("window.clipApi.saveClip()");
    const clips = path.join(t.dir, "clips");
    check(reply.ok && !!reply.path?.startsWith(clips), `saved a clip${reply.error ? `: ${reply.error}` : ""}`);
    if (reply.path) {
      const video = summarise(runTool(locateTool("ffprobe"), [...PROBE_ARGS, reply.path]));
      say(`clip: ${video.codec} ${video.width}x${video.height}, ${video.frameRate.toFixed(2)} fps, ${video.duration.toFixed(2)} s`);
      check(video.codec === "h264" && Math.abs(video.frameRate - 60) < 2, "the clip is H.264 at 60 fps");
      check(video.duration >= 13.5 && video.duration <= 17, "the clip is about 15 s long");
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
    const rows = await listProcesses(process.pid, 10);
    say("processes with the window closed, while recording:");
    say(processTable(rows));
    check(rows.some((r) => r.name === "ffmpeg.exe") && rows.some((r) => r.name === "audio-helper.exe"),
      "FFmpeg and the audio helper are running");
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
