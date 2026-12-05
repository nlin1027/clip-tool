/** Command-line options of the recorder. Pure. */
import { AudioSources } from "../audio/protocol";
import { Hotkey, parseHotkey } from "../platform/hotkey";

export type Resolution = "native" | { width: number; height: number };

export interface RecordOptions {
  clipSeconds: number;
  fps: number;
  resolution: Resolution;
  bitrateKbps: number;
  /** Undefined means Videos\Clips. */
  folder?: string;
  hotkey: Hotkey;
  /** The notification sound. */
  sound: boolean;
  audio: AudioSources & { offsetMs: number };
}

const PRESETS: Record<string, Resolution> = {
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  native: "native",
};

const KNOWN = ["length", "fps", "resolution", "bitrate", "folder", "hotkey", "no-sound", "system-audio", "mic", "av-offset-ms"];

/** "90", "90s" or "10m", in seconds. */
function parseLength(text: string): number {
  const m = /^(\d+)(s|m)?$/.exec(text);
  const seconds = m ? Number(m[1]) * (m[2] === "m" ? 60 : 1) : NaN;
  if (!(seconds >= 15 && seconds <= 600)) throw new Error(`--length must be 15 s to 10 min, got "${text}"`);
  return seconds;
}

/** "5000", "5000k" or "5M", in kbit/s. */
function parseBitrate(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/i.exec(text);
  const kbps = m ? Math.round(Number(m[1]) * (m[2]?.toLowerCase() === "m" ? 1000 : 1)) : NaN;
  if (!(kbps >= 500 && kbps <= 100000)) throw new Error(`--bitrate must be 500k to 100M, got "${text}"`);
  return kbps;
}

function parseAudio(flags: Map<string, string>): RecordOptions["audio"] {
  const system = flags.get("system-audio") ?? "on";
  if (system !== "on" && system !== "off") throw new Error(`--system-audio must be on or off, got "${system}"`);
  const mic = flags.get("mic") ?? "off";
  if (!mic) throw new Error("--mic needs off, default or a device id (see --list-devices)");
  const text = flags.get("av-offset-ms") ?? "0";
  const offsetMs = /^-?\d+$/.test(text) ? Number(text) : NaN;
  if (!(Math.abs(offsetMs) <= 2000)) throw new Error(`--av-offset-ms must be a whole number from -2000 to 2000, got "${text}"`);
  return { systemAudio: system === "on", mic: mic === "off" ? null : mic, offsetMs };
}

export function parseRecordOptions(flags: Map<string, string>): RecordOptions {
  for (const key of flags.keys()) {
    if (!KNOWN.includes(key)) throw new Error(`unknown option --${key}; known: ${KNOWN.map((k) => `--${k}`).join(" ")}`);
  }
  const fps = Number(flags.get("fps") ?? 30);
  if (fps !== 30 && fps !== 60) throw new Error("--fps must be 30 or 60");
  const name = flags.get("resolution") ?? "720p";
  if (!Object.prototype.hasOwnProperty.call(PRESETS, name)) {
    throw new Error(`--resolution must be one of ${Object.keys(PRESETS).join(", ")}`);
  }
  const folder = flags.get("folder");
  if (folder === "") throw new Error("--folder needs a path");
  return {
    clipSeconds: parseLength(flags.get("length") ?? "60"),
    fps,
    resolution: PRESETS[name],
    bitrateKbps: parseBitrate(flags.get("bitrate") ?? "5000"),
    folder,
    hotkey: parseHotkey(flags.get("hotkey") ?? "Alt+F10"),
    sound: !flags.has("no-sound"),
    audio: parseAudio(flags),
  };
}

export function estimatedMegabytes(bitrateKbps: number, seconds: number): number {
  return (bitrateKbps * seconds) / 8 / 1000;
}
