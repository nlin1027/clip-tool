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
  listClips: "library:list",
  wantThumbnails: "library:visible",
  renameClip: "library:rename",
  deleteClip: "library:delete",
  revealClip: "library:reveal",
  library: "library:changed",
  clip: "library:clip",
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

/** One clip in the grid. The window never learns or sends file paths for access; it uses `id`. */
export interface ClipItem {
  id: string;
  /** The file name without `.mp4`. */
  name: string;
  /** Unix time in milliseconds. */
  modified: number;
  size: number;
  /** Null until read, and for files that cannot be read. */
  duration: number | null;
  width: number;
  height: number;
  state: "pending" | "ready" | "unreadable";
  /** A `clip-media:` URL, or null if there is no picture. */
  thumbnail: string | null;
  /** A `clip-media:` URL. */
  video: string;
}

export interface LibraryView {
  /** Those matching the search, newest first. */
  clips: ClipItem[];
  /** How many there are without the search. */
  total: number;
  problem: string | null;
}

export interface RenameReply extends Result {
  clip?: ClipItem;
}

export interface DeleteReply extends Result {
  /** False if the user cancelled, or on failure. */
  deleted: boolean;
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
  listClips(query: string): Promise<LibraryView>;
  onLibrary(listener: () => void): void;
  onClip(listener: (clip: ClipItem) => void): void;
  wantThumbnails(ids: string[]): Promise<Result>;
  renameClip(id: string, name: string): Promise<RenameReply>;
  deleteClip(id: string): Promise<DeleteReply>;
  revealClip(id: string): Promise<Result>;
}
