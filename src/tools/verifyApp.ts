/**
 * `npm run verify-app` (needs `npm run build-helper`): runs the app in self-test mode, then kills a
 * second instance to look for orphans. Everything, including recordings of the screen and system
 * sound, goes into temporary folders that are deleted. Real settings, clips, startup entries and the
 * Recycle Bin are not touched and the microphone is not used. Screenshots stay in logs\verify-app\.
 * The clip library is tested with clips made from synthetic sources; playing one is measured twice.
 */
import { ChildProcess, spawn } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { ProcessRow } from "../app/selfTest";
import { TEST_CLIPS } from "../app/selfTestKit";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { DEFAULT_SETTINGS, Settings } from "../settings/schema";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let failures = 0;

function check(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${text}`);
  if (!ok) failures++;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function prepare(changes: Partial<Settings> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clip-tool-app-test-"));
  mkdirSync(path.join(dir, "userData"));
  const settings: Settings = {
    ...DEFAULT_SETTINGS, clipSeconds: 15, clipsFolder: path.join(dir, "clips"), hotkey: "Ctrl+Alt+Shift+F20", ...changes,
  };
  writeFileSync(path.join(dir, "userData", "settings.json"), JSON.stringify(settings));
  return dir;
}

/** An H.264 clip from FFmpeg's test sources: nothing from this PC is in it. */
function synthesise(file: string, size: string, fps: number, seconds: number, extra: string[]): void {
  runTool(locateTool("ffmpeg"), [
    "-hide_banner", "-loglevel", "error", "-n",
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${fps}:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", String(fps * 2), ...extra,
    "-c:a", "aac", "-shortest", file,
  ], 180000);
}

/** Sets a clip's date to `hours` before now, which fixes its place in the grid. */
function age(file: string, hours: number): void {
  const when = new Date(Date.now() - hours * 3600000);
  utimesSync(file, when, when);
}

function bigClip(clips: string): void {
  mkdirSync(clips, { recursive: true });
  const file = path.join(clips, `${TEST_CLIPS.big}.mp4`);
  synthesise(file, "1920x1080", 60, TEST_CLIPS.bigSeconds, ["-b:v", "8M", "-maxrate", "8M", "-bufsize", "16M", "-movflags", "+faststart"]);
  age(file, 1);
}

function libraryClips(clips: string): void {
  bigClip(clips);
  const at = (title: string) => path.join(clips, `${title}.mp4`);
  synthesise(at(TEST_CLIPS.small), "320x180", 30, 3, ["-movflags", "+faststart"]);
  copyFileSync(at(TEST_CLIPS.small), at(TEST_CLIPS.other));
  writeFileSync(at(TEST_CLIPS.corrupt), randomBytes(200000));
  // Without "faststart" the index is at the end, so half a file is like a copy still under way.
  synthesise(at(TEST_CLIPS.half), "320x180", 30, 3, []);
  truncateSync(at(TEST_CLIPS.half), Math.floor(statSync(at(TEST_CLIPS.half)).size / 2));
  [TEST_CLIPS.small, TEST_CLIPS.other, TEST_CLIPS.corrupt, TEST_CLIPS.half].forEach((title, i) => age(at(title), 2 + i));
  for (let i = 1; i <= TEST_CLIPS.fillers; i++) {
    copyFileSync(at(TEST_CLIPS.small), at(TEST_CLIPS.filler(i)));
    age(at(TEST_CLIPS.filler(i)), 10 + i / 60);
  }
  mkdirSync(path.join(clips, "folder.mp4"));
}

function launch(dir: string, extra: string[] = [], changes: NodeJS.ProcessEnv = {}): { child: ChildProcess; exited: Promise<number | null> } {
  // Outside Electron, the package's export is the path of its executable.
  // CLIPTOOL_APP_EXE tests a packaged build instead: it already knows where its code is.
  const packaged = process.env.CLIPTOOL_APP_EXE;
  const electron = packaged || (require("electron") as unknown as string);
  const env = { ...process.env, ...changes };
  delete env.ELECTRON_RUN_AS_NODE;
  // The checks must not depend on the test window staying uncovered while the PC is in use.
  const visible = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-features=CalculateNativeWinOcclusion"];
  const args = [...(packaged ? [] : [ROOT]), `--self-test=${dir}`, ...visible, ...extra];
  const child = spawn(electron, args, { stdio: "ignore", env });
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", (e) => {
      console.log(`could not start Electron: ${e.message}`);
      resolve(-1);
    });
    child.once("close", resolve);
  });
  return { child, exited };
}

const readIf = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

function discard(dir: string): void {
  // Only ever a folder that prepare() made.
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (e) {
    check(false, `could not delete ${dir} (it may hold recordings): ${(e as Error).message}`);
  }
}

function keepLog(dir: string, name: string): void {
  const out = path.join(ROOT, "logs", "verify-app");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, name), readIf(path.join(dir, "userData", "logs", "app.log")));
}

async function mainRun(): Promise<void> {
  console.log("== App self-test (a few minutes; a window opens on top and closes, a sound plays)");
  const dir = prepare();
  console.log("making test clips...");
  libraryClips(path.join(dir, "clips"));
  const { child, exited } = launch(dir);
  let limit: NodeJS.Timeout | undefined;
  const code = await Promise.race([exited, new Promise<number>((r) => (limit = setTimeout(() => r(-2), 660000)))]);
  clearTimeout(limit); // a pending timer would keep this tool running
  if (code === -2) child.kill();
  process.stdout.write(readIf(path.join(dir, "report.txt")));
  check(code === 0, `the app quit cleanly (${code})`);
  await sleep(2000);
  const pids: { pid: number; name: string }[] = JSON.parse(readIf(path.join(dir, "pids.json")) || "[]");
  const left = pids.filter((p) => alive(p.pid));
  check(pids.length > 0 && !left.length, `nothing is left running after quit ${left.map((p) => `${p.name} ${p.pid}`).join(", ")}`);
  const buffer = path.join(dir, "buffer");
  check(existsSync(buffer) && readdirSync(buffer).length === 0, "the temporary buffer was removed");
  const clips = path.join(dir, "clips");
  check(existsSync(clips) && readdirSync(clips).every((n) => n.endsWith(".mp4")), "no temporary files in the clips folder");
  keepLog(dir, "app.log");
  discard(dir);
}

async function orphanRun(): Promise<void> {
  console.log("\n== The app's main process is killed while recording");
  const dir = prepare();
  const { child, exited } = launch(dir, ["--self-test-orphan"]);
  try {
    const marker = path.join(dir, "recording.json");
    for (let i = 0; i < 240 && !existsSync(marker) && child.exitCode === null; i++) await sleep(500);
    if (!existsSync(marker) || !child.pid) {
      process.stdout.write(readIf(path.join(dir, "report.txt")));
      return check(false, "the orphan target never started recording");
    }
    const rows: ProcessRow[] = JSON.parse(runTool("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "app-processes.ps1"),
      "-RootPid", String(child.pid), "-SampleSeconds", "1", "-Json",
    ]));
    check(rows.some((r) => r.name === "ffmpeg.exe") && rows.some((r) => r.name === "audio-helper.exe"),
      `found ${rows.length} processes, including FFmpeg and the audio helper`);
    child.kill(); // TerminateProcess: no chance to clean up
    await exited;
    await sleep(5000);
    const survivors = rows.filter((r) => alive(r.pid));
    check(!survivors.length, `nothing survived the kill ${survivors.map((r) => `${r.name} ${r.pid}`).join(", ")}`);
    for (const r of survivors) if (/^(ffmpeg|audio-helper|electron)\.exe$/.test(r.name)) process.kill(r.pid);
  } finally {
    child.kill();
    keepLog(dir, "orphan.log");
    await sleep(2000);
    discard(dir);
  }
}

/** `variant` is the value of CLIPTOOL_DEFAULT_CHROMIUM: empty for the app's own switches. */
async function playbackRun(label: string, variant: string): Promise<void> {
  console.log(`\n== Playback measurement, ${label} (a window plays a silent test pattern on top)`);
  const dir = prepare({ recordOnLaunch: false });
  try {
    bigClip(path.join(dir, "clips"));
    const { child, exited } = launch(dir, ["--self-test-playback"], { CLIPTOOL_DEFAULT_CHROMIUM: variant });
    let limit: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<number>((r) => (limit = setTimeout(() => r(-2), 240000)))]);
    clearTimeout(limit);
    if (code === -2) child.kill();
    const report = readIf(path.join(dir, "report.txt"));
    process.stdout.write(report);
    mkdirSync(path.join(ROOT, "logs", "verify-app"), { recursive: true });
    writeFileSync(path.join(ROOT, "logs", "verify-app", `playback-${variant ? "default-chromium" : "app"}.txt`), report);
    check(code === 0, `the playback run quit cleanly (${code})`);
    await sleep(2000);
  } finally {
    discard(dir);
  }
}

async function main(): Promise<void> {
  await mainRun();
  await playbackRun("as the app runs (hardware acceleration off)", "");
  await playbackRun("with Chromium's defaults, for comparison", "1");
  await orphanRun();
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
  console.log(`logs and screenshot: ${path.join(ROOT, "logs", "verify-app")}`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((e: Error) => {
  console.error(e.stack ?? e.message);
  process.exit(1);
});
