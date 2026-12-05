/** Pure parsing of ffprobe JSON. */
export interface VideoSummary {
  codec: string;
  width: number;
  height: number;
  frameRate: number;
  duration: number;
  frames: number;
  keyframeIntervals: { min: number; max: number } | null;
  color: { range: string; space: string; transfer: string; primaries: string };
}

export function summarise(json: string): VideoSummary {
  const data = JSON.parse(json);
  const s = data.streams?.[0];
  if (!s) throw new Error("no video stream");
  const [num, den] = String(s.avg_frame_rate).split("/").map(Number);
  const frames: any[] = data.frames ?? [];
  const keys = frames.filter((f) => f.key_frame === 1).map((f) => Number(f.pts_time));
  const gaps = keys.slice(1).map((t, i) => t - keys[i]);
  return {
    codec: s.codec_name,
    width: s.width,
    height: s.height,
    frameRate: num / den,
    duration: Number(data.format?.duration),
    frames: frames.length,
    keyframeIntervals: gaps.length ? { min: Math.min(...gaps), max: Math.max(...gaps) } : null,
    color: {
      range: s.color_range ?? "unset",
      space: s.color_space ?? "unset",
      transfer: s.color_transfer ?? "unset",
      primaries: s.color_primaries ?? "unset",
    },
  };
}

export const PROBE_ARGS = [
  "-v", "error",
  "-select_streams", "v:0",
  "-show_entries",
  "stream=codec_name,width,height,avg_frame_rate,color_range,color_space,color_transfer,color_primaries:format=duration:frame=key_frame,pts_time",
  "-of", "json",
];
