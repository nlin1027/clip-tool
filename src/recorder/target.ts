/** Which monitor to capture and at what output size. Pure. */
import { Monitor, selectPrimary } from "./monitors";

/** A preset's box, or the monitor's own size. */
export type Resolution = "native" | { width: number; height: number };

/** How a monitor is remembered between launches. Null means "the primary monitor, whichever it is". */
export interface MonitorPreference {
  /** Device interface path: identifies the physical monitor on its port. */
  id: string;
  /** `\\.\DISPLAYn`; used only if no interface path is available. */
  device: string;
}

export interface MonitorChoice {
  monitor: Monitor;
  /** The preferred monitor is not connected and the primary one is used instead. */
  fellBack: boolean;
}

export function findMonitor(monitors: readonly Monitor[], pref: MonitorPreference): Monitor | undefined {
  if (pref.id) {
    const byId = monitors.find((m) => m.id === pref.id);
    if (byId) return byId;
    // Another monitor may have taken over the device name; only trust it where no ids exist.
    return monitors.find((m) => !m.id && !!pref.device && m.device === pref.device);
  }
  return pref.device ? monitors.find((m) => m.device === pref.device) : undefined;
}

export function chooseMonitor(monitors: Monitor[], pref: MonitorPreference | null | undefined): MonitorChoice {
  const found = pref ? findMonitor(monitors, pref) : undefined;
  if (found) return { monitor: found, fellBack: false };
  return { monitor: selectPrimary(monitors), fellBack: !!pref };
}

export interface OutputSize {
  width: number;
  height: number;
  /** The preset is larger than the monitor, so the monitor's own size is used. */
  capped: boolean;
}

const even = (n: number): number => Math.max(2, n - (n % 2));
const nearestEven = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

/**
 * A preset such as 720p fixes the shorter side; the other follows the monitor's aspect ratio.
 * Never larger than the monitor.
 */
export function outputSize(resolution: Resolution, monitor: { width: number; height: number }): OutputSize {
  const native = { width: even(monitor.width), height: even(monitor.height) };
  if (resolution === "native") return { ...native, capped: false };
  const wanted = Math.min(resolution.width, resolution.height);
  const available = Math.min(monitor.width, monitor.height);
  if (wanted >= available) return { ...native, capped: wanted > available };
  const scale = wanted / available;
  return monitor.width >= monitor.height
    ? { width: nearestEven(monitor.width * scale), height: even(wanted), capped: false }
    : { width: even(wanted), height: nearestEven(monitor.height * scale), capped: false };
}
