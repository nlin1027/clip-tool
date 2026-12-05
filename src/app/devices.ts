/** What the machine offers, and how it appears in the settings. */
import { execFile } from "node:child_process";
import { listCaptureDevicesAsync, locateNative } from "../audio/helper";
import type { AudioDevice } from "../audio/protocol";
import type { Choice, SettingsPatch } from "../ipc/contract";
import { detectAllEncoders, ENCODER_BY_SETTING, EncoderResult } from "../recorder/encoders";
import { locateTool } from "../recorder/ffmpeg";
import { enumerateMonitorsAsync, Monitor } from "../recorder/monitors";
import { findMonitor } from "../recorder/target";
import { ENCODER_SETTINGS, SavedMicrophone, SavedMonitor, Settings } from "../settings/schema";

export interface Probes {
  tools(): Promise<{ ffmpeg: string; byHandle: boolean }>;
  encoders(ffmpeg: string): Promise<EncoderResult[]>;
  monitors(): Promise<Monitor[]>;
  /** The native audio helper; throws if it has not been built. */
  helper(): string;
  microphones(helper: string): Promise<AudioDevice[]>;
}

function filterHelp(ffmpeg: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, ["-hide_banner", "-h", "filter=gfxcapture"], { encoding: "utf8", timeout: 30000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

export const systemProbes: Probes = {
  async tools() {
    const ffmpeg = locateTool("ffmpeg");
    return { ffmpeg, byHandle: /^\s*hmonitor\s/m.test(await filterHelp(ffmpeg)) };
  },
  encoders: detectAllEncoders,
  monitors: enumerateMonitorsAsync,
  helper: () => locateNative("audio-helper"),
  microphones: listCaptureDevicesAsync,
};

export const monitorKey = (m: { id?: string; device?: string }): string => m.id || m.device || "";

function monitorLabel(m: Monitor): string {
  const name = m.device ? m.device.replace(/^\\\\\.\\/, "") : `monitor ${m.index + 1}`;
  return `${name}: ${m.width}x${m.height} at ${m.x},${m.y}${m.primary ? " (primary)" : ""}`;
}

export function monitorChoices(monitors: Monitor[], saved: SavedMonitor | null): { choices: Choice[]; selected: string } {
  const choices: Choice[] = [{ value: "", label: "Primary monitor" }];
  for (const m of monitors) if (monitorKey(m)) choices.push({ value: monitorKey(m), label: monitorLabel(m) });
  if (!saved) return { choices, selected: "" };
  const found = findMonitor(monitors, saved);
  if (found) return { choices, selected: monitorKey(found) };
  choices.push({ value: monitorKey(saved), label: `${saved.label} (not connected)` });
  return { choices, selected: monitorKey(saved) };
}

export function microphoneChoices(devices: AudioDevice[], saved: SavedMicrophone | null): { choices: Choice[]; selected: string } {
  const choices: Choice[] = [{ value: "", label: "Off" }, { value: "default", label: "Default microphone" }];
  for (const d of devices) choices.push({ value: d.id, label: d.name });
  if (saved && !choices.some((c) => c.value === saved.id)) choices.push({ value: saved.id, label: `${saved.name} (not connected)` });
  return { choices, selected: saved?.id ?? "" };
}

const ENCODER_NAMES = { auto: "Auto", nvenc: "NVENC", amf: "AMF", qsv: "Quick Sync", software: "Software (x264)" };

export function encoderChoices(results: EncoderResult[]): Choice[] {
  return ENCODER_SETTINGS.map((value) => {
    if (value === "auto") return { value, label: ENCODER_NAMES.auto };
    const result = results.find((r) => r.encoder === ENCODER_BY_SETTING[value]);
    const state = !result ? "not tested" : result.works ? "available" : "unavailable";
    const untested = value === "amf" || value === "qsv" ? ", untested on real hardware" : "";
    return { value, label: `${ENCODER_NAMES[value]} (${state}${untested})` };
  });
}

/** Applies a validated change. Monitors and microphones must be ones that were offered. */
export function applyPatch(settings: Settings, patch: SettingsPatch, monitors: Monitor[], devices: AudioDevice[]): Settings {
  const { monitor, microphone, ...plain } = patch;
  const next: Settings = { ...settings, ...plain };
  if (monitor !== undefined) {
    if (monitor === "") next.monitor = null;
    else if (!settings.monitor || monitor !== monitorKey(settings.monitor)) {
      const found = monitors.find((m) => monitorKey(m) === monitor);
      if (!found) throw new Error("that monitor is not connected");
      next.monitor = { id: found.id ?? "", device: found.device ?? "", label: monitorLabel(found).replace(" (primary)", "") };
    }
  }
  if (microphone !== undefined) {
    if (microphone === "") next.microphone = null;
    else if (microphone !== settings.microphone?.id) {
      const found = devices.find((d) => d.id === microphone);
      if (!found && microphone !== "default") throw new Error("that microphone is not connected");
      next.microphone = { id: microphone, name: found?.name ?? "Default microphone" };
    }
  }
  return next;
}
