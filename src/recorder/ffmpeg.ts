import { spawn, spawnSync, ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import * as path from "node:path";

/** Repository root, seen from dist/src/recorder. */
export const ROOT = path.resolve(__dirname, "..", "..", "..");
export const VENDOR_DIR = path.join(ROOT, "vendor", "ffmpeg");

/** The bundled build, or an explicit override. Never silently picks up whatever is on PATH. */
export function locateTool(name: "ffmpeg" | "ffprobe", override = process.env.FFMPEG_DIR): string {
  const file = path.join(override ?? path.join(VENDOR_DIR, "bin"), `${name}.exe`);
  if (!existsSync(file)) {
    throw new Error(`${file} not found. Run "npm run fetch-ffmpeg", or set FFMPEG_DIR to a folder containing ${name}.exe`);
  }
  return file;
}

export function runTool(exe: string, args: string[], timeout = 60000): string {
  const r = spawnSync(exe, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`${path.basename(exe)} ${args.join(" ")} failed (${r.status}): ${r.stderr || r.error?.message}`);
  }
  return r.stdout;
}

export interface Capture {
  child: ChildProcess;
  /** Resolves when FFmpeg exits; rejects if it failed or had to be killed. */
  done: Promise<void>;
  /** Asks FFmpeg to finish the file ("q" on stdin). */
  stop(): void;
}

export function startCapture(ffmpeg: string, args: string[], logFile: string, timeoutMs: number): Capture {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const log = createWriteStream(logFile);
  log.write(`${ffmpeg}\n${JSON.stringify(args)}\n\n`);
  const child = spawn(ffmpeg, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
  child.stderr!.pipe(log, { end: false });

  let killed = false;
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    if (child.exitCode !== null || killTimer) return;
    child.stdin!.write("q");
    killTimer = setTimeout(() => {
      killed = true;
      child.kill();
    }, 10000);
  };
  child.stdin!.on("error", () => {});
  const watchdog = setTimeout(stop, timeoutMs);

  const done = new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(watchdog);
      clearTimeout(killTimer);
      log.end(`\nexit: ${child.exitCode}${killed ? " (killed)" : ""}\n`, () => (error ? reject(error) : resolve()));
    };
    child.once("error", finish);
    child.once("close", (code) =>
      finish(code === 0 && !killed ? undefined : new Error(`FFmpeg ${killed ? "was killed" : `exited ${code}`}; see ${logFile}`)),
    );
  });
  return { child, done, stop };
}
