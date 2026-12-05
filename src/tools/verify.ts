/**
 * Hardware checks: `npm run verify -- --orphan --static --recorder --audio` (default: all). Needs
 * `npm run build-helper`. Records the primary monitor and system audio briefly into temp folders and
 * deletes everything it recorded. The microphone is used only with --with-mic.
 */
import { ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { createSessionDir, defaultBufferRoot, removeSessionDir } from "../buffer/sessionDir";
import { SegmentStore } from "../buffer/store";
import { locateNative } from "../audio/helper";
import { parseHotkey } from "../platform/hotkey";
import { WinHelper } from "../platform/winHelper";
import { captureFactory } from "../recorder/captureRun";
import { chooseEncoder, detectEncoders } from "../recorder/encoders";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { parseFlags } from "../recorder/session";
import { streams } from "./clipProbe";
import { audioCheck } from "./verifyAudio";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const testRoot = () => mkdtempSync(path.join(os.tmpdir(), "clip-tool-verify-"));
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

async function startTestCapture(dir: string, onSegment: () => void, log: (m: string) => void, withAudio = false) {
  const ffmpeg = locateTool("ffmpeg");
  const store = new SegmentStore(600, () => true);
  const factory = captureFactory(
    {
      ffmpeg, sessionDir: dir, encoder: chooseEncoder(detectEncoders(ffmpeg)), byHandle: true,
      resolution: { width: 1280, height: 720 }, fps: 30, bitrateKbps: 5000,
      audio: withAudio ? { helper: locateNative("audio-helper"), systemAudio: true, mic: null, offsetMs: 0 } : undefined,
    },
    store,
    log,
  );
  return { run: await factory(1, onSegment), store };
}

/** Runs inside a throwaway Node process that the orphan check kills. */
async function orphanChild(dir: string): Promise<void> {
  let announced = false;
  let pid = "";
  let audioPid = "";
  await startTestCapture(dir, () => {
    if (!announced) console.log(`recording ${pid} ${audioPid}`);
    announced = true;
  }, (m) => {
    pid = /ffmpeg pid (\d+)/.exec(m)?.[1] ?? pid;
    audioPid = /audio helper pid (\d+)/.exec(m)?.[1] ?? audioPid;
  }, true);
}

async function orphanCheck(): Promise<void> {
  console.log("\n== FFmpeg and the audio helper when their parent is killed");
  const root = testRoot();
  const dir = createSessionDir(root);
  const parent = spawn(process.execPath, [__filename, `--orphan-child=${dir}`], { stdio: ["pipe", "pipe", "inherit"] });
  const pids = await new Promise<number[]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the child never started recording")), 60000);
    createInterface({ input: parent.stdout! }).on("line", (line) => {
      const m = /^recording (\d+) (\d+)$/.exec(line);
      if (!m) return;
      clearTimeout(timer);
      resolve([Number(m[1]), Number(m[2])]);
    });
  });
  parent.kill(); // TerminateProcess: the child gets no chance to clean up
  await sleep(3000);
  pids.forEach((pid, i) => {
    const name = i ? "audio helper" : "FFmpeg";
    const survived = alive(pid);
    check(!survived, `${name} (pid ${pid}) ${survived ? "survived" : "ended with"} its killed parent`);
    if (survived) process.kill(pid);
  });
  await sleep(500);
  removeSessionDir(dir);
  rmdirSync(root);
}

async function staticCheck(): Promise<void> {
  console.log("\n== Static screen (a black window covers the primary monitor for about 45 s; do not touch)");
  const window = spawn("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "static-window.ps1"), "-Seconds", "50",
  ], { stdio: "ignore" });
  const helper = new WinHelper(parseHotkey("Ctrl+Alt+Shift+F24"), (m) => console.log(m));
  await helper.start(() => {});
  await sleep(3000);
  const root = testRoot();
  const dir = createSessionDir(root);
  const arrivals: number[] = [];
  const { run, store } = await startTestCapture(dir, () => arrivals.push(Date.now()), () => {});
  try {
    await sleep(5000);
    let from = arrivals.length;
    await sleep(12000);
    console.log(`without nudges: ${arrivals.length - from} segments finished in 12 s`);
    from = arrivals.length;
    const media = store.run(1)?.lastEnd ?? 0;
    const nudger = setInterval(() => helper.nudge(), 500);
    await sleep(12000);
    clearInterval(nudger);
    const advanced = (store.run(1)?.lastEnd ?? 0) - media;
    check(arrivals.length - from >= 9, `with nudges every 500 ms: ${arrivals.length - from} segments, ${advanced.toFixed(1)} s of video in 12 s`);
    console.log(await helper.stats());
  } finally {
    await run.stop();
    await helper.stop();
    window.kill();
    removeSessionDir(dir);
    rmdirSync(root);
  }
}

/** `unbroken`: saved during one capture run, so length and frame spacing must be exact. */
function inspect(file: string, unbroken: boolean): void {
  const data = JSON.parse(runTool(locateTool("ffprobe"), [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=codec_name,width,height:format=duration:frame=key_frame,pts_time", "-of", "json", file,
  ]));
  const times: number[] = data.frames.map((f: any) => Number(f.pts_time));
  const gap = Math.max(...times.slice(1).map((t, i) => t - times[i]));
  const s = data.streams[0];
  console.log(`${path.basename(file)}: ${s.codec_name} ${s.width}x${s.height}, ${Number(data.format.duration).toFixed(2)} s, ` +
    `${times.length} frames, largest frame spacing ${(gap * 1000).toFixed(1)} ms, ${statSync(file).size} bytes`);
  if (unbroken) {
    const seconds = Number(data.format.duration);
    check(seconds >= 14.9 && seconds <= 16.5, "length is the requested 15 s, within one segment");
    check(gap < 0.05, "frame timestamps are continuous (30 fps)");
  }
  check(data.frames[0].key_frame === 1, "starts with a keyframe");
  check(streams(file).audio?.codec === "aac", "has an AAC audio track");
  const head = readFileSync(file).subarray(0, 4096).toString("latin1");
  check(head.includes("moov"), "moov atom is at the front (faststart)");
  runTool(locateTool("ffmpeg"), ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
}

async function endToEnd(): Promise<void> {
  console.log("\n== Recorder: three quick saves, FFmpeg killed, save again (about 70 s)");
  const folder = testRoot();
  const recorder: ChildProcess = spawn(process.execPath, [
    path.join(ROOT, "dist", "src", "cli", "record.js"),
    `--folder=${folder}`, "--length=15", "--no-sound", "--hotkey=Ctrl+Alt+Shift+F23",
  ], { stdio: ["pipe", "pipe", "inherit"] });
  const clips: string[] = [];
  createInterface({ input: recorder.stdout! }).on("line", (line) => {
    console.log(`  | ${line}`);
    const m = /^saved: (.*\.mp4) \(/.exec(line);
    if (m) clips.push(m[1]);
  });
  const exited = new Promise<number | null>((r) => recorder.once("close", r));
  const type = (command: string) => recorder.stdin!.write(`${command}\n`);
  const ffmpegPid = () => {
    const all = [...readFileSync(path.join(ROOT, "logs", "recorder.log"), "utf8").matchAll(/ffmpeg pid (\d+)/g)];
    return Number(all[all.length - 1]?.[1]);
  };
  try {
    await sleep(30000);
    for (let i = 0; i < 3; i++) {
      type("save");
      await sleep(200);
    }
    await sleep(8000);
    const first = ffmpegPid();
    check(alive(first), `FFmpeg pid ${first} is running`);
    process.kill(first);
    await sleep(10000);
    const second = ffmpegPid();
    check(second !== first && alive(second), `capture restarted (pid ${second})`);
    type("save");
    type("status");
    await sleep(8000);
    type("quit");
    const code = await Promise.race([exited, sleep(30000).then(() => -1)]);
    check(code === 0, `recorder exited cleanly (${code})`);
    await sleep(1000);
    check(!alive(second), "no FFmpeg left behind");
    check(clips.length === 4, `4 clips saved (${clips.length})`);
    check(new Set(clips).size === clips.length, "every clip has its own name");
    check(readdirSync(folder).every((n) => n.endsWith(".mp4")), "no temporary files in the clips folder");
    check(!readdirSync(defaultBufferRoot()).length, "temp buffer removed");
    // The fourth clip spans the forced restart.
    clips.forEach((clip, i) => inspect(clip, i < 3));
  } finally {
    recorder.kill();
    await sleep(1000);
    // Only files inside the folder this check created.
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder, name));
    rmdirSync(folder);
  }
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  const child = flags.get("orphan-child");
  if (child) return orphanChild(child);
  const all = !["orphan", "static", "recorder", "audio"].some((f) => flags.has(f));
  if (all || flags.has("orphan")) await orphanCheck();
  if (all || flags.has("static")) await staticCheck();
  if (all || flags.has("recorder")) await endToEnd();
  if (all || flags.has("audio")) await audioCheck(check, flags.has("with-mic"));
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((e: Error) => {
  console.error(e.stack ?? e.message);
  process.exit(1);
});
