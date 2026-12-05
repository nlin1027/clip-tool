/** What the tray shows for each recorder state. Pure. */
import type { RecorderState, ServiceStatus } from "../service/recorderService";

export type IconKind = "recording" | "busy" | "paused" | "stopped" | "failed";

export interface TrayView {
  icon: IconKind;
  tooltip: string;
  /** The disabled first line of the menu. */
  headline: string;
  toggleLabel: string;
  /** What the toggle does. */
  toggle: "start" | "stop";
  canSave: boolean;
}

const ICONS: Record<RecorderState, IconKind> = {
  recording: "recording", starting: "busy", restarting: "busy", paused: "paused", stopped: "stopped", failed: "failed",
};

const HEADLINES: Record<RecorderState, string> = {
  recording: "Recording",
  starting: "Starting to record",
  restarting: "Restarting capture",
  paused: "Recording paused",
  stopped: "Not recording",
  failed: "RECORDING FAILED",
};

/** Windows cuts tray tooltips at 127 characters. */
const TOOLTIP_MAX = 127;

export function trayView(status: ServiceStatus): TrayView {
  const { state, detail, wanted } = status;
  const headline = HEADLINES[state];
  const text = `Clip Tool: ${headline}${detail ? ` (${detail.split("\n")[0]})` : ""}`;
  const stops = wanted && state !== "failed";
  return {
    icon: ICONS[state],
    tooltip: text.length > TOOLTIP_MAX ? `${text.slice(0, TOOLTIP_MAX - 3)}...` : text,
    headline,
    toggle: stops ? "stop" : "start",
    toggleLabel: stops ? "Stop recording" : state === "failed" ? "Retry recording" : "Start recording",
    canSave: status.segments > 0,
  };
}
