/**
 * `npm run verify-app` (needs `npm run build-helper`): runs the app in self-test mode, then kills a
 * second instance to look for orphans. Everything, including recordings of the screen and system
 * sound, goes into temporary folders that are deleted. Real settings and startup entries are not
 * touched and the microphone is not used. The UI screenshot stays in logs\verify-app\ui.png.
 */
import { ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProcessRow } from "../app/selfTest";
import { ROOT, runTool } from "../recorder/ffmpeg";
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

function prepare(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clip-tool-app-test-"));
  mkdirSync(path.join(dir, "userData"));
  const settings: Settings = {
    ...DEFAULT_SETTINGS, clipSeconds: 15, clipsFolder: path.join(dir, "clips"), hotkey: "Ctrl+Alt+Shift+F20",
  };
  writeFileSync(path.join(dir, "userData", "settings.json"), JSON.stringify(settings));
  return dir;
}

function launch(dir: string, extra: string[] = []): { child: ChildProcess; exited: Promise<number | null> } {
  // Outside Electron, the package's export is the path of its executable.
  const electron = require("electron") as unknown as string;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [ROOT, `--self-test=${dir}`, ...extra], { stdio: "ignore", env });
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
  console.log("== App self-test (about 2 minutes; a window opens and closes, a sound plays)");
  const dir = prepare();
  const { child, exited } = launch(dir);
  let limit: NodeJS.Timeout | undefined;
  const code = await Promise.race([exited, new Promise<number>((r) => (limit = setTimeout(() => r(-2), 420000)))]);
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

async function main(): Promise<void> {
  await mainRun();
  await orphanRun();
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
  console.log(`logs and screenshot: ${path.join(ROOT, "logs", "verify-app")}`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((e: Error) => {
  console.error(e.stack ?? e.message);
  process.exit(1);
});
