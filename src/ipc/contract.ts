/** Everything that crosses between the window and the main process. Types and channel names only. */
import type { KeyPress } from "../platform/accelerator";
import type { ServiceStatus } from "../service/recorderService";
import type { Settings } from "../settings/schema";

export const CHANNELS = {
  getView: "view:get",
  view: "view:changed",
  updateSettings: "settings:update",
  setHotkey: "hotkey:set",
  captureHotkey: "hotkey:capture",
  startRecording: "recording:start",
  stopRecording: "recording:stop",
  saveClip: "clip:save",
  chooseFolder: "folder:choose",
  openFolder: "folder:open",
  openLog: "log:open",
  refreshDevices: "devices:refresh",
} as const;

export type Channel = (typeof CHANNELS)[keyof typeof CHANNELS];

/** The settings the window may change. The folder and the hotkey have their own requests. */
export type SettingsPatch = Partial<Pick<Settings,
  "resolution" | "fps" | "clipSeconds" | "bitrateKbps" | "encoder" | "systemAudio" | "audioOffsetMs" |
  "startWithWindows" | "recordOnLaunch" | "saveSound" | "notification">> & {
    /** A value from `AppView.monitors`; "" is the primary monitor. */
    monitor?: string;
    /** A value from `AppView.microphones`; "" is off. */
    microphone?: string;
  };

export interface Choice {
  value: string;
  label: string;
}

export interface Notice {
  time: string;
  level: "info" | "warning" | "error";
  text: string;
}

export interface AppView {
  /** False until devices and encoders have been probed. */
  ready: boolean;
  status: ServiceStatus;
  settings: Settings;
  clipsFolder: string;
  estimateMb: number;
  /** The output size on the chosen monitor, in words. */
  output: string;
  monitors: Choice[];
  selectedMonitor: string;
  microphones: Choice[];
  selectedMicrophone: string;
  encoders: Choice[];
  hotkeyProblem: string | null;
  /** Conditions that currently hold. */
  warnings: string[];
  /** Recent events, newest first. */
  notices: Notice[];
  logFile: string;
}

export interface Result {
  ok: boolean;
  error?: string;
}

export interface SaveReply extends Result {
  path?: string;
}

export interface ClipApi {
  getView(): Promise<AppView>;
  onView(listener: (view: AppView) => void): void;
  updateSettings(patch: SettingsPatch): Promise<Result>;
  setHotkey(press: KeyPress): Promise<Result>;
  captureHotkey(active: boolean): Promise<Result>;
  startRecording(): Promise<Result>;
  stopRecording(): Promise<Result>;
  saveClip(): Promise<SaveReply>;
  chooseFolder(): Promise<Result>;
  openFolder(): Promise<Result>;
  openLog(): Promise<Result>;
  refreshDevices(): Promise<Result>;
}
