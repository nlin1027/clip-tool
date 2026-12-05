/** Pure FFmpeg argument building. No I/O here. */

export type Pipeline = "gfxcapture" | "ddagrab";
export type Encoder = "h264_nvenc" | "h264_amf" | "h264_qsv";

export interface CaptureOptions {
  pipeline: Pipeline;
  encoder: Encoder;
  /** gfxcapture monitor selector: the HMONITOR if the build supports it, else an index. */
  monitor: { hmonitor: string } | { index: number };
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  keyframeSeconds: number;
  durationSeconds?: number;
  output: string;
}

/** Raw 48 kHz stereo PCM from the audio helper, whose sample 0 belongs to wall-clock time `t0Us`. */
export interface AudioInput {
  pipe: string;
  /** Unix time in microseconds. */
  t0Us: number;
  /** Positive values delay the audio against the video. */
  offsetMs: number;
}

export type BufferOptions = Omit<CaptureOptions, "durationSeconds"> & { audio?: AudioInput };

export const AUDIO_KBPS = 160;
/** Frames over which the video time origin is estimated at the start of a run. */
const SETTLE_FRAMES = 30;

/**
 * Moves video timestamps onto the audio's time origin without depending on what origin the capture
 * filter uses: each frame keeps its capture spacing and is shifted by one constant, the smallest
 * (wall clock - T0 - timestamp) seen over the first frames, i.e. from the least delayed one.
 */
export function videoClockFilter(t0Us: number): string {
  if (!Number.isInteger(t0Us) || t0Us <= 0) throw new Error(`t0Us must be a positive integer, got ${t0Us}`);
  const sample = `RTCTIME-${t0Us}-PTS`;
  return `settb=AVTB,setpts='PTS+if(lt(N,${SETTLE_FRAMES}),st(0,if(eq(N,0),${sample},min(ld(0),${sample}))),ld(0))'`;
}

export function audioInputArgs(a: AudioInput): string[] {
  if (!Number.isFinite(a.offsetMs) || Math.abs(a.offsetMs) > 2000) throw new Error(`audio offset out of range: ${a.offsetMs}`);
  return [
    "-thread_queue_size", "256", "-probesize", "32", "-analyzeduration", "0",
    "-f", "s16le", "-ar", "48000", "-ch_layout", "stereo",
    ...(a.offsetMs ? ["-itsoffset", (a.offsetMs / 1000).toFixed(3)] : []),
    "-i", a.pipe,
  ];
}

export function validateOptions(o: CaptureOptions): void {
  const positive: [string, number][] = [
    ["width", o.width],
    ["height", o.height],
    ["fps", o.fps],
    ["bitrateKbps", o.bitrateKbps],
    ["keyframeSeconds", o.keyframeSeconds],
  ];
  for (const [name, value] of positive) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer, got ${value}`);
    }
  }
  if (o.width % 2 || o.height % 2) throw new Error("width and height must be even");
  if (o.durationSeconds !== undefined && !(o.durationSeconds > 0)) {
    throw new Error("durationSeconds must be positive");
  }
  if (o.encoder === "h264_qsv") {
    throw new Error("QSV capture is not implemented (no Intel GPU to verify it on); refusing to fall back");
  }
}

/** Metadata only: describes the BT.601 limited-range YUV that NVENC produces from BGRA. */
const COLOR_PARAMS = "setparams=range=tv:colorspace=smpte170m:color_primaries=bt709:color_trc=bt709";

export function buildFilterGraph(o: CaptureOptions, audio?: AudioInput): string {
  if (o.pipeline === "gfxcapture") {
    const selector = "hmonitor" in o.monitor ? `hmonitor=${o.monitor.hmonitor}` : `monitor_idx=${o.monitor.index}`;
    const clock = audio ? `${videoClockFilter(audio.t0Us)},` : "";
    return (
      `gfxcapture=${selector}:max_framerate=${o.fps}:width=${o.width}:height=${o.height}` +
      `:resize_mode=scale_aspect,${clock}fps=${o.fps},${COLOR_PARAMS}[v]`
    );
  }
  if (audio) throw new Error("audio is only supported with gfxcapture");
  if (!("index" in o.monitor)) throw new Error("ddagrab needs a DXGI output index");
  // Experimental: this exact graph is the borderless candidate that still has to be proven.
  // scale_d3d11 failed in an earlier probe; see docs/milestone1.md.
  return (
    `ddagrab=output_idx=${o.monitor.index}:framerate=${o.fps},` +
    `scale_d3d11=width=${o.width}:height=${o.height}:format=nv12,${COLOR_PARAMS}[v]`
  );
}

export function encoderArgs(o: CaptureOptions): string[] {
  const rate = `${o.bitrateKbps}k`;
  const gop = String(o.fps * o.keyframeSeconds);
  const common = ["-b:v", rate, "-maxrate", rate, "-bufsize", `${o.bitrateKbps * 2}k`, "-g", gop, "-bf", "0"];
  const forced = ["-force_key_frames", `expr:gte(t,n_forced*${o.keyframeSeconds})`];
  switch (o.encoder) {
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "cbr", ...common, "-forced-idr", "1", ...forced];
    case "h264_amf":
      return ["-c:v", "h264_amf", "-rc", "cbr", ...common, ...forced];
    case "h264_qsv":
      throw new Error("QSV capture is not implemented");
  }
}

/**
 * gfxcapture hands BGRA to NVENC, which converts to BT.601 limited-range YUV (checked with
 * `npm run analyze -- <file> --color`). setparams alone leaves the H.264 VUI saying bt470bg and the
 * bitstream filter alone leaves the container saying gbr, so both are needed. No pixels change.
 */
export function colorTagArgs(): string[] {
  return ["-bsf:v", "h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=1:matrix_coefficients=6"];
}

export function buildCaptureArgs(o: CaptureOptions): string[] {
  validateOptions(o);
  const duration = o.durationSeconds === undefined ? [] : ["-t", String(o.durationSeconds)];
  return [
    "-hide_banner",
    "-loglevel", "info",
    "-nostats",
    "-n",
    "-filter_complex", buildFilterGraph(o),
    "-map", "[v]",
    ...encoderArgs(o),
    ...colorTagArgs(),
    ...duration,
    "-movflags", "+faststart",
    o.output,
  ];
}

/**
 * Endless capture into MPEG-TS segments, one per keyframe interval. `output` is the segment file
 * pattern, relative to FFmpeg's working directory. Each finished segment is announced on stdout.
 */
export function buildBufferArgs(o: BufferOptions): string[] {
  validateOptions(o);
  const audio = o.audio;
  return [
    "-hide_banner",
    "-loglevel", "warning",
    "-nostats",
    ...(audio ? audioInputArgs(audio) : []),
    "-filter_complex", buildFilterGraph(o, audio),
    "-map", "[v]",
    ...(audio ? ["-map", "0:a"] : []),
    ...encoderArgs(o),
    ...colorTagArgs(),
    // The filter graph already yields a constant rate; its offset against the audio must survive.
    ...(audio ? ["-fps_mode:v", "passthrough", "-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`] : []),
    "-f", "segment",
    "-segment_format", "mpegts",
    // Keeps the unfinished segment on disk current, so it survives a crash.
    "-segment_format_options", "flush_packets=1",
    "-segment_time", String(o.keyframeSeconds),
    // Tolerates timestamp rounding, so that the cut lands on the forced keyframe.
    "-segment_time_delta", (0.5 / o.fps).toFixed(6),
    "-segment_list", "pipe:1",
    "-segment_list_type", "csv",
    o.output,
  ];
}

/** Short synthetic encode used to find out whether a hardware encoder really works. */
export function buildEncoderTestArgs(encoder: Encoder): string[] {
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "color=size=1280x720:rate=30:duration=0.5",
    "-c:v", encoder,
    "-f", "null",
    "-",
  ];
}
