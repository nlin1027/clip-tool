/** Starts and supervises the native audio helper (native\audio-helper.cpp). */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { ROOT } from "../recorder/ffmpeg";
import { AudioDevice, AudioHealth, AudioSources, AudioStatus, describeStatus, helperArgs, parseAudioLine } from "./protocol";

export const HELPER_DIR = path.join(ROOT, "build");

export function locateNative(name: "audio-helper" | "stimulus", override = process.env.AUDIO_HELPER_DIR): string {
  const file = path.join(override ?? HELPER_DIR, `${name}.exe`);
  if (!existsSync(file)) {
    throw new Error(`${file} not found. Run "npm run build-helper", or record without sound with --system-audio=off`);
  }
  return file;
}

function parseDeviceList(status: number | string | null, stdout: string, failure: string): AudioDevice[] {
  const messages = stdout.split(/\r?\n/).map(parseAudioLine);
  if (status !== 0 || !messages.some((m) => m?.type === "done")) {
    const reason = messages.map((m) => (m?.type === "error" ? m.message : "")).join("") || failure;
    throw new Error(`could not list capture devices (${status}): ${reason}`);
  }
  return messages.flatMap((m) => (m?.type === "device" ? [m.device] : []));
}

export function listCaptureDevices(exe: string): AudioDevice[] {
  const r = spawnSync(exe, ["--list-devices"], { encoding: "utf8", timeout: 20000, windowsHide: true });
  return parseDeviceList(r.status, r.stdout ?? "", r.error?.message || r.stderr);
}

export function listCaptureDevicesAsync(exe: string): Promise<AudioDevice[]> {
  return new Promise((resolve, reject) => {
    execFile(exe, ["--list-devices"], { encoding: "utf8", timeout: 20000, windowsHide: true }, (error, stdout, stderr) => {
      try {
        resolve(parseDeviceList(error ? (error.code ?? null) : 0, stdout, error?.message || stderr));
      } catch (e) {
        reject(e);
      }
    });
  });
}

export interface AudioProcess {
  pid: number | undefined;
  /** Resolves once the process is gone. */
  exited: Promise<string>;
  /** Null while healthy. */
  problem(): string | null;
  status(): string | null;
  stop(): Promise<void>;
}

export interface AudioHooks {
  log(message: string): void;
  /** Problems the user should see: a missing device, a failed helper. */
  warn(message: string): void;
}

/** Resolves once the pipe exists and capture has been opened. */
export function startAudioHelper(
  exe: string, sources: AudioSources, pipe: string, t0Us: number, hooks: AudioHooks,
): Promise<AudioProcess> {
  // Non-detached: Windows ends it with Node. The helper also watches the parent and its stdin.
  const child = spawn(exe, helperArgs(sources, pipe, t0Us, process.pid), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const health = new AudioHealth(performance.now());
  let last: AudioStatus | null = null;
  let lastError = "";
  let gone = false;
  child.stdin!.on("error", () => {});
  createInterface({ input: child.stderr! }).on("line", (line) => hooks.log(`audio helper stderr: ${line}`));

  let spawnError = "";
  const exited = new Promise<string>((resolve) => {
    child.once("error", (e) => (spawnError = e.message));
    child.once("close", (code, signal) => {
      gone = true;
      const reason = `audio helper exited (${spawnError || signal || code})${lastError ? `: ${lastError}` : ""}`;
      hooks.log(reason);
      resolve(reason);
    });
  });

  const handle: AudioProcess = {
    pid: child.pid,
    exited,
    problem: () => health.problem(performance.now()),
    status: () => (last ? describeStatus(last) : null),
    async stop() {
      if (!gone) {
        child.stdin!.end("quit\n");
        const timer = setTimeout(() => child.kill(), 2000);
        await exited;
        clearTimeout(timer);
      }
    },
  };

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("the audio helper did not become ready"));
    }, 8000);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const m = parseAudioLine(line);
      if (!m) return hooks.log(`audio helper: unexpected output: ${line.slice(0, 200)}`);
      switch (m.type) {
        case "ready":
          clearTimeout(timer);
          hooks.log(`audio helper pid ${child.pid} ready`);
          return resolve(handle);
        case "status":
          last = m;
          return health.status(m, performance.now());
        case "info":
          return hooks.log(`audio: ${m.message}`);
        case "warning":
          return hooks.warn(`audio: ${m.message}`);
        case "error":
          lastError = m.message;
          return hooks.log(`audio helper error: ${m.message}`);
        case "connected":
          return hooks.log("audio: FFmpeg connected to the pipe");
      }
    });
    void exited.then((reason) => {
      clearTimeout(timer);
      reject(new Error(reason)); // ignored if already resolved
    });
  });
}
