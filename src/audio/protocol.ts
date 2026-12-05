/** Pure: the audio helper's messages, its command line, and the judgement of whether it still works. */

export interface SourceStatus {
  active: boolean;
  /** Current resampling correction. */
  ppm: number;
  /** Jumps to the device's stated time: after silence, a glitch or a reopened device. */
  resyncs: number;
  dropped: number;
}

export interface AudioStatus {
  type: "status";
  connected: boolean;
  /** Frames produced, and frames accepted by the pipe. */
  frames: number;
  written: number;
  system: SourceStatus | null;
  mic: SourceStatus | null;
}

export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export type AudioMessage =
  | { type: "ready" }
  | { type: "connected" }
  | { type: "done" }
  | { type: "info" | "warning" | "error"; message: string }
  | { type: "device"; device: AudioDevice }
  | AudioStatus;

function sourceStatus(s: any): SourceStatus | null | undefined {
  if (s === null) return null;
  if (typeof s?.active !== "boolean" || ![s.ppm, s.resyncs, s.dropped].every(Number.isFinite)) return undefined;
  return { active: s.active, ppm: s.ppm, resyncs: s.resyncs, dropped: s.dropped };
}

export function parseAudioLine(line: string): AudioMessage | null {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  switch (d?.type) {
    case "ready":
    case "connected":
    case "done":
      return { type: d.type };
    case "info":
    case "warning":
    case "error":
      return typeof d.message === "string" ? { type: d.type, message: d.message } : null;
    case "device":
      if (typeof d.id !== "string" || !d.id || typeof d.name !== "string") return null;
      return { type: "device", device: { id: d.id, name: d.name, isDefault: d.default === true } };
    case "status": {
      const system = sourceStatus(d.system);
      const mic = sourceStatus(d.mic);
      if (system === undefined || mic === undefined || typeof d.connected !== "boolean") return null;
      if (!Number.isFinite(d.frames) || !Number.isFinite(d.written)) return null;
      return { type: "status", connected: d.connected, frames: d.frames, written: d.written, system, mic };
    }
    default:
      return null;
  }
}

export interface AudioSources {
  systemAudio: boolean;
  /** null: off; "default": the default capture device; otherwise a device id. */
  mic: string | null;
}

export const audioEnabled = (s: AudioSources): boolean => s.systemAudio || s.mic !== null;

export function helperArgs(s: AudioSources, pipe: string, t0Us: number, parentPid: number): string[] {
  return [
    `--pipe=${pipe}`,
    `--t0-us=${t0Us}`,
    `--parent=${parentPid}`,
    `--system=${s.systemAudio ? "on" : "off"}`,
    `--mic=${s.mic ?? "off"}`,
  ];
}

export const audioPipeName = (id: string): string => `\\\\.\\pipe\\clip-tool-audio-${id}`;

export function describeStatus(s: AudioStatus): string {
  const one = (name: string, v: SourceStatus | null) => (v
    ? `; ${name} ${v.active ? "active" : "MISSING"}, correction ${v.ppm.toFixed(0)} ppm, ${v.resyncs} resyncs, ${v.dropped} late samples`
    : "");
  return `audio: ${(s.written / 48000).toFixed(0)} s delivered${one("system", s.system)}${one("microphone", s.mic)}`;
}

/** Detects a helper that is silent, or whose stream FFmpeg has stopped taking. */
export class AudioHealth {
  private lastStatus: number;
  private lastProgress: number;
  private connected = false;
  private written = 0;

  constructor(startedAt: number, private readonly limitMs = 7000) {
    this.lastStatus = startedAt;
    this.lastProgress = startedAt;
  }

  status(s: AudioStatus, now: number): void {
    this.lastStatus = now;
    if (!s.connected) return;
    if (!this.connected || s.written > this.written) this.lastProgress = now;
    this.connected = true;
    this.written = s.written;
  }

  /** Null while healthy. Before FFmpeg connects, the capture stall limit applies instead. */
  problem(now: number): string | null {
    if (now - this.lastStatus > this.limitMs) return "the audio helper stopped reporting";
    if (this.connected && now - this.lastProgress > this.limitMs) return "audio stopped flowing to FFmpeg";
    return null;
  }
}
