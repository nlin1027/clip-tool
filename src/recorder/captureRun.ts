/** One FFmpeg process writing the rolling buffer. Reports finished segments from its stdout. */
import { ChildProcess, spawn } from "node:child_process";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { AudioProcess, startAudioHelper } from "../audio/helper";
import { audioEnabled, audioPipeName, AudioSources } from "../audio/protocol";
import { SEGMENT_FILE, SegmentListParser, segmentPattern } from "../buffer/segmentList";
import { AUDIO_FORMAT } from "../buffer/select";
import { randomId } from "../buffer/sessionDir";
import { SegmentStore } from "../buffer/store";
import { RunFactory, RunHandle } from "../supervisor/supervisor";
import { AudioInput, buildBufferArgs, CaptureOptions, Encoder } from "./args";
import { enumerateMonitorsAsync, Monitor } from "./monitors";
import { chooseMonitor, MonitorPreference, OutputSize, outputSize, Resolution } from "./target";

/** Monotonic seconds; the same clock for segment arrivals and key presses. */
export const clock = (): number => performance.now() / 1000;

/** What a run actually captures. */
export interface CaptureTarget extends OutputSize {
  monitor: Monitor;
  fellBack: boolean;
}

export interface CaptureConfig {
  ffmpeg: string;
  sessionDir: string;
  encoder: Encoder;
  /** Whether this build's gfxcapture accepts hmonitor=. */
  byHandle: boolean;
  resolution: Resolution;
  fps: number;
  bitrateKbps: number;
  /** Absent or null: the primary monitor. */
  monitor?: MonitorPreference | null;
  onTarget?: (target: CaptureTarget) => void;
  /** Absent, or with every source off: video only. */
  audio?: AudioSources & { helper: string; offsetMs: number };
}

export function captureFactory(
  config: CaptureConfig, store: SegmentStore, log: (m: string) => void, warn: (m: string) => void = log,
): RunFactory {
  return async (runId, onSegment) => {
    // Resolved on every start: handles and sizes change with the display setup.
    const chosen = chooseMonitor(await enumerateMonitorsAsync(), config.monitor);
    const size = outputSize(config.resolution, chosen.monitor);
    config.onTarget?.({ ...size, ...chosen });
    const monitor: CaptureOptions["monitor"] = config.byHandle
      ? { hmonitor: chosen.monitor.hmonitor } : { index: chosen.monitor.index };
    const sound = config.audio && audioEnabled(config.audio) ? config.audio : undefined;
    const input: AudioInput | undefined = sound
      ? { pipe: audioPipeName(randomId()), t0Us: Date.now() * 1000, offsetMs: sound.offsetMs }
      : undefined;
    const args = buildBufferArgs({
      pipeline: "gfxcapture", encoder: config.encoder, monitor, width: size.width, height: size.height,
      fps: config.fps, bitrateKbps: config.bitrateKbps, keyframeSeconds: 1, output: segmentPattern(runId), audio: input,
    });
    // The helper creates the pipe, so it has to be up before FFmpeg opens it.
    const audio = sound && input
      ? await startAudioHelper(sound.helper, sound, input.pipe, input.t0Us, {
        log: (m) => log(`run ${runId}: ${m}`), warn: (m) => warn(`WARNING: ${m}`),
      })
      : null;
    try {
      store.startRun(runId, `${size.width}x${size.height}@${config.fps}${audio ? AUDIO_FORMAT : ""}`);
      log(`run ${runId}: monitor ${JSON.stringify(chosen.monitor)}\n${config.ffmpeg} ${JSON.stringify(args)}`);
      return startRun(runId, config, args, store, onSegment, log, audio);
    } catch (e) {
      await audio?.stop();
      throw e;
    }
  };
}

function startRun(
  runId: number, config: CaptureConfig, args: string[], store: SegmentStore,
  onSegment: () => void, log: (m: string) => void, audio: AudioProcess | null,
): RunHandle {
  // Node places non-detached children in a job object that Windows closes when Node dies.
  const child: ChildProcess = spawn(config.ffmpeg, args, { cwd: config.sessionDir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  log(`run ${runId}: ffmpeg pid ${child.pid}`);
  let newestListed = "";
  const parser = new SegmentListParser((line) => log(`run ${runId}: unexpected segment list line: ${line}`));
  const errors: string[] = [];
  let lines = 0;

  // A run's first segment starts with audio from before the first video frame. Joining relies on
  // every segment beginning at its keyframe, so that one is not kept.
  let skipNext = audio !== null;

  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const arrived = clock();
    for (const entry of parser.feed(chunk)) {
      newestListed = entry.file;
      if (skipNext) store.skip(runId, entry, arrived);
      else store.add(runId, entry, arrived);
      skipNext = false;
      onSegment();
    }
  });
  createInterface({ input: child.stderr! }).on("line", (line) => {
    errors.push(line);
    if (errors.length > 8) errors.shift();
    // A warning repeating forever must not flood the log.
    if (++lines <= 200 || lines % 500 === 0) log(`run ${runId} ffmpeg: ${line}`);
  });
  child.stdin!.on("error", () => {});

  let stopping = false;
  let audioFailure = "";
  const running = () => child.exitCode === null && child.signalCode === null;
  /** Without its audio FFmpeg would carry on silently or stop producing video, so the run ends. */
  const failAudio = (reason: string) => {
    if (stopping || audioFailure || !running()) return;
    audioFailure = reason;
    log(`run ${runId}: ${reason}; ending this run`);
    child.kill();
  };
  // The delay lets an exiting FFmpeg, which breaks the pipe, be reported as itself.
  void audio?.exited.then((reason) => setTimeout(() => failAudio(reason), 500));
  const watchdog = audio ? setInterval(() => {
    const problem = audio.problem();
    if (problem) failAudio(problem);
  }, 1000) : undefined;
  const report = audio ? setTimeout(() => log(`run ${runId} ${audio.status() ?? "audio: no status yet"}`), 15000) : undefined;

  const exited = new Promise<string>((resolve) => {
    let spawnError = "";
    child.once("error", (e) => (spawnError = e.message));
    child.once("close", (code, signal) => {
      clearInterval(watchdog);
      clearTimeout(report);
      try {
        salvage(runId, config.sessionDir, newestListed, store, log);
      } catch (e) {
        log(`run ${runId}: could not salvage the unfinished segment: ${(e as Error).message}`);
      }
      store.endRun(runId);
      const detail = errors.length ? `: ${errors.join(" | ")}` : "";
      const reason = `${audioFailure ? `${audioFailure}; ` : ""}FFmpeg exited (${spawnError || signal || code})${detail}`;
      log(`run ${runId}: ${reason}`);
      if (!audio) return resolve(reason);
      const last = audio.status();
      if (last) log(`run ${runId} ${last}`);
      void audio.stop().then(() => resolve(reason));
    });
  });

  return {
    runId,
    exited,
    async stop() {
      if (!stopping && running()) {
        stopping = true;
        child.stdin!.write("q");
        const timer = setTimeout(() => {
          log(`run ${runId}: FFmpeg ignored q, killing it`);
          child.kill();
        }, 4000);
        void exited.then(() => clearTimeout(timer));
      }
      await exited;
    },
  };
}

/**
 * After a crash or kill, the segment being written is never listed, but its beginning is playable.
 * Keep it, so that a save around the failure loses as little as possible.
 */
export function salvage(runId: number, dir: string, newestListed: string, store: SegmentStore, log: (m: string) => void): void {
  // Zero-padded numbers: within a run, name order is segment order.
  const tail = readdirSync(dir)
    .filter((n) => Number(SEGMENT_FILE.exec(n)?.[1]) === runId && n > newestListed)
    .sort()
    .pop();
  if (!tail) return;
  const file = path.join(dir, tail);
  const run = store.run(runId);
  // Without an earlier segment its timing is unknown; a tiny file holds nothing useful.
  if (!run || run.offset === null || statSync(file).size < 188 * 100) {
    unlinkSync(file);
    return;
  }
  const now = clock();
  const length = Math.min(1, Math.max(0.1, now - (run.offset + run.lastEnd)));
  log(`run ${runId}: keeping unfinished segment ${tail}`);
  store.add(runId, { file: tail, start: run.lastEnd, end: run.lastEnd + length }, now);
}
