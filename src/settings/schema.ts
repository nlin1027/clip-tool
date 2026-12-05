/** The saved settings: defaults, validation and migration. Pure. */
import * as path from "node:path";
import { estimatedMegabytes } from "../cli/options";
import { parseHotkey } from "../platform/hotkey";
import { AUDIO_KBPS } from "../recorder/args";
import { EncoderSetting } from "../recorder/encoders";
import { MonitorPreference, Resolution } from "../recorder/target";

export const SETTINGS_VERSION = 1;

export type ResolutionSetting = "720p" | "1080p" | "1440p" | "native";

export const RESOLUTIONS: Record<ResolutionSetting, Resolution> = {
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  native: "native",
};

export const ENCODER_SETTINGS: readonly EncoderSetting[] = ["auto", "nvenc", "amf", "qsv", "software"];

export const LIMITS = {
  clipSeconds: [15, 600],
  bitrateKbps: [500, 100000],
  audioOffsetMs: [-2000, 2000],
} as const;

/** `label` is only for telling the user which monitor is missing. */
export type SavedMonitor = MonitorPreference & { label: string };

export interface SavedMicrophone {
  /** "default" or a device id from the audio helper. */
  id: string;
  name: string;
}

export interface Settings {
  version: number;
  resolution: ResolutionSetting;
  fps: 30 | 60;
  clipSeconds: number;
  bitrateKbps: number;
  encoder: EncoderSetting;
  /** Null: the primary monitor. */
  monitor: SavedMonitor | null;
  /** Null: Videos\Clips. */
  clipsFolder: string | null;
  hotkey: string;
  systemAudio: boolean;
  /** Null: off. */
  microphone: SavedMicrophone | null;
  audioOffsetMs: number;
  startWithWindows: boolean;
  recordOnLaunch: boolean;
  saveSound: boolean;
  /** A Windows notification in addition to the sound. */
  notification: boolean;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  version: SETTINGS_VERSION,
  resolution: "720p",
  fps: 30,
  clipSeconds: 60,
  bitrateKbps: 5000,
  encoder: "auto",
  monitor: null,
  clipsFolder: null,
  hotkey: "Alt+F10",
  systemAudio: true,
  microphone: null,
  audioOffsetMs: 0,
  startWithWindows: false,
  recordOnLaunch: true,
  saveSound: true,
  notification: false,
});

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && !v.includes("\0");

export const isIntegerIn = (v: unknown, [min, max]: readonly [number, number]): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export function isFolderPath(v: unknown): v is string {
  return text(v, 1000) && path.win32.isAbsolute(v) && /^([a-z]:[\\/]|\\\\[^\\/?.])/i.test(v);
}

function monitor(v: unknown): SavedMonitor | null | undefined {
  if (v === null) return null;
  if (!isRecord(v) || !text(v.id, 512) || !text(v.device, 64) || !text(v.label, 200) || !(v.id || v.device)) return undefined;
  return { id: v.id, device: v.device, label: v.label };
}

function microphone(v: unknown): SavedMicrophone | null | undefined {
  if (v === null) return null;
  if (!isRecord(v) || !text(v.id, 512) || !text(v.name, 300) || !v.id || v.id === "off") return undefined;
  return { id: v.id, name: v.name };
}

function hotkey(v: unknown): string | undefined {
  if (!text(v, 60)) return undefined;
  try {
    return parseHotkey(v).label;
  } catch {
    return undefined;
  }
}

const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const integer = (range: readonly [number, number]) => (v: unknown) => (isIntegerIn(v, range) ? v : undefined);

/** Each returns the cleaned value, or undefined if the saved one cannot be used. */
const FIELDS: { [K in Exclude<keyof Settings, "version">]: (v: unknown) => Settings[K] | undefined } = {
  resolution: (v) => (typeof v === "string" && Object.prototype.hasOwnProperty.call(RESOLUTIONS, v) ? (v as ResolutionSetting) : undefined),
  fps: (v) => (v === 30 || v === 60 ? v : undefined),
  clipSeconds: integer(LIMITS.clipSeconds),
  bitrateKbps: integer(LIMITS.bitrateKbps),
  encoder: (v) => (ENCODER_SETTINGS.includes(v as EncoderSetting) ? (v as EncoderSetting) : undefined),
  monitor,
  clipsFolder: (v) => (v === null ? null : isFolderPath(v) ? v : undefined),
  hotkey,
  systemAudio: bool,
  microphone,
  audioOffsetMs: integer(LIMITS.audioOffsetMs),
  startWithWindows: bool,
  recordOnLaunch: bool,
  saveSound: bool,
  notification: bool,
};

export interface Loaded {
  settings: Settings;
  warnings: string[];
}

/**
 * Turns whatever was saved into valid settings. Missing fields (an older file) get their default
 * silently; unusable ones get their default with a warning.
 */
export function readSettings(data: unknown): Loaded {
  const settings: Settings = { ...DEFAULT_SETTINGS };
  if (!isRecord(data)) return { settings, warnings: ["the settings file does not contain settings; using the defaults"] };
  const warnings: string[] = [];
  if (typeof data.version === "number" && data.version > SETTINGS_VERSION) {
    warnings.push("the settings were saved by a newer version; unknown ones are ignored");
  }
  for (const key of Object.keys(FIELDS) as (keyof typeof FIELDS)[]) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const value = FIELDS[key](data[key]);
    if (value === undefined) warnings.push(`saved setting "${key}" is invalid; using the default`);
    else (settings as unknown as Record<string, unknown>)[key] = value;
  }
  return { settings, warnings };
}

export function parseSettings(json: string): Loaded {
  let data: unknown;
  try {
    data = JSON.parse(json.replace(/^﻿/, ""));
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, warnings: ["the settings file is corrupt; using the defaults"] };
  }
  return readSettings(data);
}

/** What the recorder depends on. If this changes, it restarts and the buffer is lost. */
export function captureKey(s: Settings): string {
  return JSON.stringify([
    s.resolution, s.fps, s.clipSeconds, s.bitrateKbps, s.encoder, s.monitor?.id ?? null, s.monitor?.device ?? null,
    s.systemAudio, s.microphone?.id ?? null, s.audioOffsetMs,
  ]);
}

export function clipMegabytes(s: Settings): number {
  const audio = s.systemAudio || s.microphone ? AUDIO_KBPS : 0;
  return estimatedMegabytes(s.bitrateKbps + audio, s.clipSeconds);
}
