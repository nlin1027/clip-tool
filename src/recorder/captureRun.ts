/** One FFmpeg process writing the rolling buffer. Reports finished segments from its stdout. */
import { ChildProcess, spawn } from "node:child_process";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { SEGMENT_FILE, SegmentListParser, segmentPattern } from "../buffer/segmentList";
import { SegmentStore } from "../buffer/store";
import { RunFactory, RunHandle } from "../supervisor/supervisor";
import { buildBufferArgs, CaptureOptions, Encoder } from "./args";
import { enumerateMonitorsAsync, selectPrimary } from "./monitors";

/** Monotonic seconds; the same clock for segment arrivals and key presses. */
export const clock = (): number => performance.now() / 1000;

export interface CaptureConfig {
  ffmpeg: string;
  sessionDir: string;
  encoder: Encoder;
  /** Whether this build's gfxcapture accepts hmonitor=. */
  byHandle: boolean;
  resolution: "native" | { width: number; height: number };
  fps: number;
  bitrateKbps: number;
}

export function captureFactory(config: CaptureConfig, store: SegmentStore, log: (m: string) => void): RunFactory {
  return async (runId, onSegment) => {
    // Resolved on every start: handles and sizes change with the display setup.
    const primary = selectPrimary(await enumerateMonitorsAsync());
    const size = config.resolution === "native"
      ? { width: primary.width - (primary.width % 2), height: primary.height - (primary.height % 2) }
      : config.resolution;
    const monitor: CaptureOptions["monitor"] = config.byHandle ? { hmonitor: primary.hmonitor } : { index: primary.index };
    const args = buildBufferArgs({
      pipeline: "gfxcapture", encoder: config.encoder, monitor, width: size.width, height: size.height,
      fps: config.fps, bitrateKbps: config.bitrateKbps, keyframeSeconds: 1, output: segmentPattern(runId),
    });
    store.startRun(runId, `${size.width}x${size.height}@${config.fps}`);
    log(`run ${runId}: monitor ${JSON.stringify(primary)}\n${config.ffmpeg} ${JSON.stringify(args)}`);
    return startRun(runId, config, args, store, onSegment, log);
  };
}

function startRun(
  runId: number, config: CaptureConfig, args: string[], store: SegmentStore,
  onSegment: () => void, log: (m: string) => void,
): RunHandle {
  // Node places non-detached children in a job object that Windows closes when Node dies.
  const child: ChildProcess = spawn(config.ffmpeg, args, { cwd: config.sessionDir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  log(`run ${runId}: ffmpeg pid ${child.pid}`);
  let newestListed = "";
  const parser = new SegmentListParser((line) => log(`run ${runId}: unexpected segment list line: ${line}`));
  const errors: string[] = [];
  let lines = 0;

  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    const arrived = clock();
    for (const entry of parser.feed(chunk)) {
      newestListed = entry.file;
      store.add(runId, entry, arrived);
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

  const exited = new Promise<string>((resolve) => {
    let spawnError = "";
    child.once("error", (e) => (spawnError = e.message));
    child.once("close", (code, signal) => {
      try {
        salvage(runId, config.sessionDir, newestListed, store, log);
      } catch (e) {
        log(`run ${runId}: could not salvage the unfinished segment: ${(e as Error).message}`);
      }
      store.endRun(runId);
      const detail = errors.length ? `: ${errors.join(" | ")}` : "";
      const reason = `FFmpeg exited (${spawnError || signal || code})${detail}`;
      log(`run ${runId}: ${reason}`);
      resolve(reason);
    });
  });

  let stopping = false;
  return {
    runId,
    exited,
    async stop() {
      if (!stopping && child.exitCode === null && child.signalCode === null) {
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
