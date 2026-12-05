/**
 * Reads a clip's duration with ffprobe and takes one small picture with FFmpeg: software decoding of
 * a single frame, one thread, lowest process priority, so that a game keeps the machine.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import * as os from "node:os";
import type { ClipMeta } from "./cache";

/** Resolves once no process holds the clip any more, also when aborted. */
export type Generator = (source: string, picture: string, signal: AbortSignal) => Promise<ClipMeta>;

const TIMEOUT_MS = 30000;

function run(exe: string, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("cancelled"));
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch { /* it already ended */ }
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout = (stdout + d).slice(0, 200000)));
    child.stderr!.on("data", (d) => (stderr = (stderr + d).slice(-1000)));
    const kill = () => child.kill();
    const timer = setTimeout(kill, TIMEOUT_MS);
    signal.addEventListener("abort", kill);
    let failed: Error | undefined;
    child.once("error", (e) => (failed = e));
    // Only "close" proves the process, and with it its hold on the file, is gone.
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      if (signal.aborted) reject(new Error("cancelled"));
      else if (failed || code !== 0) reject(failed ?? new Error(`exit ${code}: ${stderr.trim()}`));
      else resolve(stdout);
    });
  });
}

/** `-f mov`: whatever is inside the file, it is only ever read as an MP4. */
export function probeArgs(source: string): string[] {
  return [
    "-v", "error", "-f", "mov", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", `file:${source}`,
  ];
}

export function parseProbe(json: string): Omit<ClipMeta, "thumbnail"> {
  const data = JSON.parse(json);
  const video = (data.streams ?? []).find((s: { codec_type?: string }) => s.codec_type === "video");
  const duration = Number(data.format?.duration);
  if (!video || !(video.width > 0) || !(video.height > 0)) throw new Error("no video in the file");
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("the file has no duration");
  return { duration, width: video.width, height: video.height };
}

export function thumbnailArgs(source: string, picture: string, atSeconds: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-threads", "1", "-ss", atSeconds.toFixed(3), "-f", "mov", "-i", `file:${source}`,
    "-map", "0:v:0", "-an", "-sn", "-frames:v", "1",
    "-filter_threads", "1",
    "-vf", "scale=320:180:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear:out_range=full,format=yuvj420p",
    "-threads", "1", "-q:v", "5", "-f", "mjpeg", `file:${picture}`,
  ];
}

export function ffmpegGenerator(tools: () => { ffmpeg: string; ffprobe: string }): Generator {
  return async (source, picture, signal) => {
    const { ffmpeg, ffprobe } = tools();
    const info = parseProbe(await run(ffprobe, probeArgs(source), signal));
    let thumbnail = false;
    try {
      await run(ffmpeg, thumbnailArgs(source, picture, Math.min(1, info.duration / 2)), signal);
      thumbnail = (await stat(picture)).size > 0;
    } catch (e) {
      if (signal.aborted) throw e;
    }
    return { ...info, thumbnail };
  };
}
