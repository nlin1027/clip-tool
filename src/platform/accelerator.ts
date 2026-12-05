/** Hotkey text to and from Electron: accelerator strings and key presses in the UI. Pure. */
import { parseHotkey } from "./hotkey";

const ELECTRON_MODIFIERS: Record<string, string> = { Alt: "Alt", Ctrl: "Control", Shift: "Shift", Win: "Super" };

/** Key names that differ from ours; null means Electron cannot register the key. */
const ELECTRON_KEYS: Record<string, string | null> = { ScrollLock: "Scrolllock", Pause: null };

export function toAccelerator(hotkey: string): string {
  const parts = parseHotkey(hotkey).label.split("+");
  const key = parts.pop()!;
  const numpad = /^Numpad(\d)$/.exec(key);
  const name = numpad ? `num${numpad[1]}` : key in ELECTRON_KEYS ? ELECTRON_KEYS[key] : key;
  if (name === null) throw new Error(`the ${key} key cannot be used as a hotkey in the app`);
  return [...parts.map((p) => ELECTRON_MODIFIERS[p]), name].join("+");
}

/** The parts of a DOM KeyboardEvent that identify a key combination. */
export interface KeyPress {
  code: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

const PLAIN_CODES = new Set(["Insert", "Delete", "Home", "End", "PageUp", "PageDown", "Space", "PrintScreen", "ScrollLock", "Pause"]);

/** The hotkey text for a key press. Throws, with a message for the user, if it cannot be one. */
export function hotkeyFromKeyPress(press: KeyPress): string {
  const { code } = press;
  const key = /^Key([A-Z])$/.exec(code)?.[1] ?? /^Digit(\d)$/.exec(code)?.[1]
    ?? (/^(F([1-9]|1\d|2[0-4])|Numpad\d)$/.test(code) || PLAIN_CODES.has(code) ? code : undefined);
  if (!key) throw new Error(`the key "${code}" cannot be used in a hotkey`);
  const parts = [press.ctrl && "Ctrl", press.alt && "Alt", press.shift && "Shift", press.meta && "Win", key];
  const text = parseHotkey(parts.filter(Boolean).join("+")).label;
  toAccelerator(text);
  return text;
}
