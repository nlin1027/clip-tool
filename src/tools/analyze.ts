/** Offline checks of a recording: stream properties, unique frame count and (optionally) colors. */
import { spawnSync } from "node:child_process";
import { locateTool, runTool } from "../recorder/ffmpeg";
import { PROBE_ARGS, summarise } from "../recorder/probe";

function uniqueFrames(ffmpeg: string, file: string): number {
  const out = runTool(ffmpeg, [
    "-v", "error", "-i", file, "-vf", "mpdecimate", "-fps_mode", "passthrough",
    "-progress", "pipe:1", "-f", "null", "-",
  ]);
  const counts = [...out.matchAll(/^frame=\s*(\d+)/gm)];
  if (!counts.length) throw new Error("could not read frame count");
  return Number(counts[counts.length - 1][1]);
}

/** Patch colors drawn by scripts/test-window.ps1, left to right. */
const PATCHES = [[191, 0, 0], [0, 191, 0], [0, 0, 191], [128, 128, 128]];

function colorCheck(ffmpeg: string, file: string, at: number): void {
  let worst = 0;
  PATCHES.forEach((expected, i) => {
    const r = spawnSync(ffmpeg, [
      "-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1",
      "-vf", `format=yuv420p,crop=16:16:${152 + 320 * i}:136,scale=in_color_matrix=auto,format=rgb24`,
      "-f", "rawvideo", "-",
    ]);
    if (r.status !== 0 || r.stdout.length < 3) throw new Error(`color sample failed: ${r.stderr}`);
    const mean = [0, 1, 2].map((c) => {
      let sum = 0;
      for (let p = c; p < r.stdout.length; p += 3) sum += r.stdout[p];
      return Math.round(sum / (r.stdout.length / 3));
    });
    const error = Math.max(...mean.map((v, c) => Math.abs(v - expected[c])));
    worst = Math.max(worst, error);
    console.log(`patch ${i}: expected ${expected} got ${mean} (max channel error ${error})`);
  });
  console.log(worst <= 6 ? "color check PASSED" : "color check FAILED");
  if (worst > 6) process.exitCode = 1;
}

function main() {
  const [file, ...flags] = process.argv.slice(2);
  if (!file) throw new Error("usage: npm run analyze -- <file.mp4> [--color]");
  const ffmpeg = locateTool("ffmpeg");
  const summary = summarise(runTool(locateTool("ffprobe"), [...PROBE_ARGS, file]));
  console.log(summary);
  const unique = uniqueFrames(ffmpeg, file);
  console.log(`unique frames (mpdecimate): ${unique} of ${summary.frames}, ${(unique / summary.duration).toFixed(1)}/s`);
  if (flags.includes("--color")) colorCheck(ffmpeg, file, summary.duration / 2);
}

try {
  main();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
