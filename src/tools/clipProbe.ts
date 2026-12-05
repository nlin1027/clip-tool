/** Reads a saved clip for the audio checks. */
import { spawnSync } from "node:child_process";
import { FrameLuma, parseLumaLog } from "../audio/analysis";
import { locateTool, runTool } from "../recorder/ffmpeg";

export const AUDIO_RATE = 48000;

export function frameLuma(file: string): FrameLuma[] {
  return parseLumaLog(runTool(locateTool("ffmpeg"), [
    "-v", "error", "-i", file, "-an",
    "-vf", "scale=32:18,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-",
    "-f", "null", "-",
  ]));
}

/** Mono samples whose index 0 is the file's time 0, with any gaps filled by silence. */
export function monoSamples(file: string): Float32Array {
  const r = spawnSync(locateTool("ffmpeg"), [
    "-v", "error", "-i", file, "-vn", "-af", "aresample=async=1:first_pts=0",
    "-ac", "1", "-ar", String(AUDIO_RATE), "-f", "f32le", "-",
  ], { maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  if (r.status !== 0) throw new Error(`could not decode audio of ${file}: ${r.stderr}`);
  const out = new Float32Array(Math.floor(r.stdout.length / 4));
  for (let i = 0; i < out.length; i++) out[i] = r.stdout.readFloatLE(i * 4);
  return out;
}

export interface StreamSummary {
  audio: { codec: string; rate: number; channels: number; duration: number } | null;
  videoDuration: number;
  /** Largest distance between consecutive video frames, seconds. */
  largestFrameGap: number;
}

export function streams(file: string): StreamSummary {
  const ffprobe = locateTool("ffprobe");
  const data = JSON.parse(runTool(ffprobe, [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,duration", "-of", "json", file,
  ]));
  const video = data.streams.find((s: any) => s.codec_type === "video");
  const audio = data.streams.find((s: any) => s.codec_type === "audio");
  const times = runTool(ffprobe, [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file,
  ]).split(/\r?\n/).map(parseFloat).filter(Number.isFinite);
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i] - times[i - 1]);
  return {
    audio: audio
      ? { codec: audio.codec_name, rate: Number(audio.sample_rate), channels: audio.channels, duration: Number(audio.duration) }
      : null,
    videoDuration: Number(video.duration),
    largestFrameGap: gap,
  };
}
