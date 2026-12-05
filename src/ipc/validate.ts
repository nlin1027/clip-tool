/** Checks everything the window sends before the main process uses it. Pure. */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIP_ID } from "../library/media";
import type { KeyPress } from "../platform/accelerator";
import { ENCODER_SETTINGS, isIntegerIn, isRecord, LIMITS, RESOLUTIONS } from "../settings/schema";
import type { SettingsPatch } from "./contract";

type Test = (v: unknown) => boolean;

const bool: Test = (v) => typeof v === "boolean";
const choice: Test = (v) => typeof v === "string" && v.length <= 512 && !v.includes("\0");

const PATCH: Record<keyof SettingsPatch, Test> = {
  resolution: (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(RESOLUTIONS, v),
  fps: (v) => v === 30 || v === 60,
  clipSeconds: (v) => isIntegerIn(v, LIMITS.clipSeconds),
  bitrateKbps: (v) => isIntegerIn(v, LIMITS.bitrateKbps),
  encoder: (v) => (ENCODER_SETTINGS as readonly unknown[]).includes(v),
  monitor: choice,
  microphone: choice,
  systemAudio: bool,
  audioOffsetMs: (v) => isIntegerIn(v, LIMITS.audioOffsetMs),
  startWithWindows: bool,
  recordOnLaunch: bool,
  saveSound: bool,
  notification: bool,
};

const LABELS: Partial<Record<keyof SettingsPatch, string>> = {
  clipSeconds: "clip length must be 15 s to 10 min",
  bitrateKbps: "bitrate must be 0.5 to 100 Mbps",
  audioOffsetMs: "the A/V offset must be -2000 to 2000 ms",
};

export function validatePatch(value: unknown): SettingsPatch {
  if (!isRecord(value)) throw new Error("invalid settings change");
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(PATCH, key)) throw new Error(`setting "${key.slice(0, 40)}" cannot be changed this way`);
    const k = key as keyof SettingsPatch;
    if (!PATCH[k](value[key])) throw new Error(LABELS[k] ?? `invalid value for "${key}"`);
    patch[key] = value[key];
  }
  return patch as SettingsPatch;
}

export function validateKeyPress(value: unknown): KeyPress {
  if (!isRecord(value) || typeof value.code !== "string" || value.code.length > 40 ||
    ![value.ctrl, value.alt, value.shift, value.meta].every(bool)) {
    throw new Error("invalid key press");
  }
  return {
    code: value.code, ctrl: value.ctrl as boolean, alt: value.alt as boolean,
    shift: value.shift as boolean, meta: value.meta as boolean,
  };
}

export function validateBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("expected true or false");
  return value;
}

/** Longest list of visible clips the window may send. */
export const MAX_VISIBLE = 200;

export function validateClipId(value: unknown): string {
  if (typeof value !== "string" || !CLIP_ID.test(value)) throw new Error("invalid clip");
  return value;
}

export function validateClipIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_VISIBLE) throw new Error("invalid list of clips");
  return value.map(validateClipId);
}

export function validateQuery(value: unknown): string {
  if (typeof value !== "string" || value.length > 200) throw new Error("invalid search");
  return value;
}

/** Only the shape; `nameFromTitle` explains what is wrong with a name. */
export function validateClipTitle(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid name");
  if (value.length > 400) throw new Error("the name is too long");
  return value;
}

export function expectArguments(args: readonly unknown[], count: number): void {
  if (args.length !== count) throw new Error(`expected ${count} argument(s), got ${args.length}`);
}

/** Only the app's own page may make requests. */
export function isAppPage(url: string, page: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:" || parsed.host || parsed.search) return false;
    parsed.hash = "";
    return path.resolve(fileURLToPath(parsed)).toLowerCase() === path.resolve(page).toLowerCase();
  } catch {
    return false;
  }
}
