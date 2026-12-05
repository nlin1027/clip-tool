/**
 * Desktop services the recorder needs. Today a PowerShell helper provides them; Electron's
 * globalShortcut, powerMonitor and screen events can replace it behind these interfaces.
 */

export interface Hotkey {
  /** Win32 MOD_* flags. */
  modifiers: number;
  /** Win32 virtual-key code. */
  vk: number;
  label: string;
}

export type DesktopEvent =
  | "hotkey"
  | "display-change"
  | "sleep" | "wake"
  | "lock" | "unlock"
  | "display-off" | "display-on";

export interface Desktop {
  /** Resolves with null, or with why the hotkey could not be registered. */
  start(onEvent: (event: DesktopEvent) => void): Promise<{ hotkeyProblem: string | null }>;
  /** Causes an invisible repaint so that a capture of a static screen gets a frame. */
  nudge(): void;
  /** Short sound; never takes focus. */
  notify(kind: "saved" | "failed"): void;
  /** Resource use of the helper, if there is one. */
  stats(): Promise<string | null>;
  stop(): Promise<void>;
}

const MODIFIERS: Record<string, [number, string]> = {
  alt: [1, "Alt"], ctrl: [2, "Ctrl"], control: [2, "Ctrl"], shift: [4, "Shift"], win: [8, "Win"],
};

const NAMED: Record<string, [number, string]> = {
  insert: [0x2d, "Insert"], delete: [0x2e, "Delete"], home: [0x24, "Home"], end: [0x23, "End"],
  pageup: [0x21, "PageUp"], pagedown: [0x22, "PageDown"], space: [0x20, "Space"],
  printscreen: [0x2c, "PrintScreen"], pause: [0x13, "Pause"], scrolllock: [0x91, "ScrollLock"],
};
/** Keys that are reasonable as a global hotkey without any modifier (besides F-keys). */
const BARE_OK = new Set([0x2c, 0x13, 0x91]);

export function parseHotkey(text: string): Hotkey {
  const parts = text.split("+").map((p) => p.trim().toLowerCase());
  const key = parts.pop() ?? "";
  let modifiers = 0;
  const labels: string[] = [];
  for (const p of parts) {
    const m = MODIFIERS[p];
    if (!m || modifiers & m[0]) throw new Error(`invalid hotkey modifier "${p}" in "${text}"`);
    modifiers |= m[0];
    labels.push(m[1]);
  }
  let vk: number;
  let label: string;
  const f = /^f([1-9]|1[0-9]|2[0-4])$/.exec(key);
  const numpad = /^numpad([0-9])$/.exec(key);
  if (f) [vk, label] = [0x70 + Number(f[1]) - 1, key.toUpperCase()];
  else if (numpad) [vk, label] = [0x60 + Number(numpad[1]), `Numpad${numpad[1]}`];
  else if (/^[a-z0-9]$/.test(key)) [vk, label] = [key.toUpperCase().charCodeAt(0), key.toUpperCase()];
  else if (Object.prototype.hasOwnProperty.call(NAMED, key)) [vk, label] = NAMED[key];
  else throw new Error(`unknown key "${key}" in hotkey "${text}"`);
  if (!modifiers && !f && !BARE_OK.has(vk)) throw new Error(`hotkey "${text}" needs a modifier such as Alt or Ctrl`);
  return { modifiers, vk, label: [...labels, label].join("+") };
}
