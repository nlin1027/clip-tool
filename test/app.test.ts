import { test } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { applyPatch, encoderChoices, microphoneChoices, monitorChoices } from "../src/app/devices";
import { iconPixels } from "../src/app/icons";
import { loginItem } from "../src/app/loginItem";
import { ReturnDetector } from "../src/app/recovery";
import { IconKind, trayView } from "../src/app/status";
import { expectArguments, isAppPage, validateBoolean, validateKeyPress, validatePatch } from "../src/ipc/validate";
import { hotkeyFromKeyPress, toAccelerator } from "../src/platform/accelerator";
import { HotkeyBinding } from "../src/platform/hotkeyBinding";
import { parseEncoderTest, selectEncoder } from "../src/recorder/encoders";
import { Monitor, parseMonitorJson } from "../src/recorder/monitors";
import { chooseMonitor, outputSize } from "../src/recorder/target";
import { RecorderState, ServiceStatus } from "../src/service/recorderService";
import { DEFAULT_SETTINGS } from "../src/settings/schema";

const press = (code: string, mods: Partial<Record<"ctrl" | "alt" | "shift" | "meta", boolean>> = {}) =>
  ({ code, ctrl: false, alt: false, shift: false, meta: false, ...mods });

test("hotkeys convert to Electron accelerators", () => {
  assert.equal(toAccelerator("Alt+F10"), "Alt+F10");
  assert.equal(toAccelerator("ctrl+shift+s"), "Control+Shift+S");
  assert.equal(toAccelerator("Win+Numpad3"), "Super+num3");
  assert.equal(toAccelerator("ScrollLock"), "Scrolllock");
  assert.throws(() => toAccelerator("Pause"), /cannot be used/);
  assert.throws(() => toAccelerator("S"));
});

test("key presses become hotkey text", () => {
  assert.equal(hotkeyFromKeyPress(press("F10", { alt: true })), "Alt+F10");
  assert.equal(hotkeyFromKeyPress(press("KeyS", { ctrl: true, shift: true })), "Ctrl+Shift+S");
  assert.equal(hotkeyFromKeyPress(press("Digit5", { meta: true })), "Win+5");
  assert.equal(hotkeyFromKeyPress(press("PrintScreen")), "PrintScreen");
  for (const bad of [press("KeyS"), press("Escape", { alt: true }), press("AltLeft", { alt: true }),
    press("F25"), press("Pause", { ctrl: true }), press("constructor", { ctrl: true })]) {
    assert.throws(() => hotkeyFromKeyPress(bad), bad.code);
  }
});

test("a refused binding keeps the old one", () => {
  const held = new Set<string>();
  const taken = new Set(["Alt+F10"]);
  const binding = new HotkeyBinding({
    register: (a) => (taken.has(a) ? false : (held.add(a), true)),
    unregister: (a) => void held.delete(a),
  }, () => {});
  assert.match(binding.set("Alt+F10")!, /NVIDIA/);
  assert.ok(binding.problem);
  assert.equal(binding.set("F9"), null);
  assert.equal(binding.problem, null);
  assert.ok(binding.set("Alt+F10"));
  assert.deepEqual([binding.current, binding.problem, [...held]], ["F9", null, ["F9"]]);
  binding.suspend();
  assert.equal(held.size, 0);
  assert.ok(binding.set("Alt+F10"));
  assert.deepEqual([...held], ["F9"]);
  assert.equal(binding.set("Ctrl+F9"), null);
  assert.deepEqual([...held], ["Control+F9"]);
  binding.suspend();
  taken.add("Control+F9");
  binding.resume();
  assert.ok(binding.problem);
  binding.dispose();
});

test("window requests are validated", () => {
  assert.deepEqual(validatePatch({ fps: 60, monitor: "" }), { fps: 60, monitor: "" });
  const bad: unknown[] = [
    null, [], "x", { clipsFolder: "C:\\x" }, { hotkey: "F9" }, { version: 2 }, { fps: 45 }, { clipSeconds: 14 },
    { clipSeconds: 15.5 }, { bitrateKbps: NaN }, { encoder: "libx264" }, { resolution: "constructor" },
    { systemAudio: 1 }, { monitor: "x".repeat(600) }, { microphone: "a\0b" }, { toString: 1 },
    JSON.parse('{"__proto__": 1}'),
  ];
  for (const b of bad) assert.throws(() => validatePatch(b), JSON.stringify(b));
  assert.deepEqual(validateKeyPress({ ...press("F9"), extra: 1 }), press("F9"));
  assert.throws(() => validateKeyPress({ code: "F9" }));
  assert.throws(() => validateKeyPress(press("x".repeat(50))));
  assert.throws(() => validateBoolean("true"));
  assert.throws(() => expectArguments([1], 0));
});

test("only the app's own page is trusted", () => {
  const page = path.resolve("dist", "src", "ui", "index.html");
  assert.ok(isAppPage(pathToFileURL(page).href, page));
  assert.ok(isAppPage(`${pathToFileURL(page).href}#x`, page));
  for (const bad of ["https://example.com/index.html", pathToFileURL(path.resolve("other.html")).href,
    `${pathToFileURL(page).href}?a=1`, "file://server/share/index.html", "about:blank", ""]) {
    assert.equal(isAppPage(bad, page), false, bad);
  }
});

const screen = (index: number, width: number, height: number, primary: boolean, id: string): Monitor => ({
  index, hmonitor: String(100 + index), x: primary ? 0 : 1920, y: 0, width, height, primary,
  device: `\\\\.\\DISPLAY${index + 1}`, id,
});

test("monitors are remembered by identity; a missing one falls back to the primary, visibly", () => {
  const list = [screen(0, 1920, 1080, true, "A"), screen(1, 2560, 1440, false, "B")];
  const pick = (id: string, device = "") => chooseMonitor(list, { id, device });
  assert.deepEqual([pick("B").monitor.id, pick("B").fellBack], ["B", false]);
  assert.deepEqual([pick("C", "\\\\.\\DISPLAY2").monitor.id, pick("C", "\\\\.\\DISPLAY2").fellBack], ["A", true]);
  assert.equal(pick("", "\\\\.\\DISPLAY2").monitor.id, "B");
  assert.deepEqual([chooseMonitor(list, null).monitor.id, chooseMonitor(list, null).fellBack], ["A", false]);
});

test("monitor device strings are decoded", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const [m] = parseMonitorJson(JSON.stringify({
    index: 0, hmonitor: "1", x: 0, y: 0, width: 800, height: 600, primary: true, device: b64("\\\\.\\DISPLAY1"), id: "",
  }));
  assert.equal(m.device, "\\\\.\\DISPLAY1");
  assert.equal(m.id, undefined);
});

test("output size keeps the aspect ratio and never upscales", () => {
  const p720 = { width: 1280, height: 720 };
  const p1440 = { width: 2560, height: 1440 };
  const full = { width: 1920, height: 1080 };
  assert.deepEqual(outputSize(p720, full), { ...p720, capped: false });
  assert.deepEqual(outputSize(p1440, full), { ...full, capped: true });
  assert.deepEqual(outputSize({ width: 1920, height: 1080 }, full), { ...full, capped: false });
  assert.deepEqual(outputSize(p720, { width: 3440, height: 1440 }), { width: 1720, height: 720, capped: false });
  assert.deepEqual(outputSize(p720, { width: 1920, height: 1200 }), { width: 1152, height: 720, capped: false });
  assert.deepEqual(outputSize(p720, { width: 1080, height: 1920 }), { width: 720, height: 1280, capped: false });
  assert.deepEqual(outputSize("native", { width: 1367, height: 769 }), { width: 1366, height: 768, capped: false });
});

test("an explicit encoder is never replaced", () => {
  const results = [
    parseEncoderTest("h264_nvenc", 0, ""), parseEncoderTest("h264_amf", 1, "no AMF"),
    parseEncoderTest("h264_qsv", 1, "no QSV"), parseEncoderTest("libx264", 0, ""),
  ];
  assert.equal(selectEncoder("auto", results), "h264_nvenc");
  assert.equal(selectEncoder("software", results), "libx264");
  assert.throws(() => selectEncoder("amf", results), /no AMF/);
  assert.throws(() => selectEncoder("qsv", []), /not available/);
  assert.throws(() => selectEncoder("auto", results.slice(1)), /not falling back/);
  assert.match(encoderChoices(results)[2].label, /unavailable, untested/);
});

test("recorder states map to distinct tray views", () => {
  const view = (state: RecorderState, over: Partial<ServiceStatus> = {}) =>
    trayView({ state, detail: "", wanted: state !== "stopped", bufferedSeconds: 0, segments: 0, ...over });
  const expected: [RecorderState, IconKind, "start" | "stop"][] = [
    ["recording", "recording", "stop"], ["starting", "busy", "stop"], ["restarting", "busy", "stop"],
    ["paused", "paused", "stop"], ["stopped", "stopped", "start"], ["failed", "failed", "start"],
  ];
  for (const [state, icon, toggle] of expected) assert.deepEqual([view(state).icon, view(state).toggle], [icon, toggle], state);
  assert.equal(view("failed").toggleLabel, "Retry recording");
  assert.match(view("failed", { detail: "boom\nmore" }).tooltip, /FAILED \(boom\)$/);
  assert.ok(view("failed", { detail: "x".repeat(500) }).tooltip.length <= 127);
  assert.equal(view("stopped", { segments: 3 }).canSave, true);
});

test("tray icons differ per state", () => {
  const kinds: IconKind[] = ["recording", "busy", "paused", "stopped", "failed"];
  const icons = kinds.map((k) => iconPixels(k));
  assert.ok(icons.every((i) => i.length === 32 * 32 * 4));
  assert.equal(new Set(icons.map((i) => i.toString("base64"))).size, kinds.length);
  const centre = (16 * 32 + 16) * 4;
  assert.deepEqual([...icons[0].subarray(centre, centre + 4)], [45, 45, 225, 255]);
});

test("device lists keep an absent saved device, and only offered ones can be chosen", () => {
  const monitors = [screen(0, 1920, 1080, true, "A")];
  const saved = { id: "B", device: "d", label: "DISPLAY2" };
  const shown = monitorChoices(monitors, saved);
  assert.equal(shown.selected, "B");
  assert.match(shown.choices[shown.choices.length - 1].label, /not connected/);
  assert.match(microphoneChoices([], { id: "m", name: "USB" }).choices[2].label, /USB \(not connected\)/);
  const settings = { ...DEFAULT_SETTINGS, monitor: saved };
  assert.deepEqual(applyPatch(settings, { monitor: "B" }, monitors, []).monitor, saved);
  assert.equal(applyPatch(settings, { monitor: "" }, monitors, []).monitor, null);
  assert.equal(applyPatch(settings, { monitor: "A" }, monitors, []).monitor?.id, "A");
  assert.throws(() => applyPatch(settings, { monitor: "Z" }, monitors, []), /not connected/);
  assert.throws(() => applyPatch(settings, { microphone: "Z" }, monitors, []), /not connected/);
  assert.equal(applyPatch(settings, { microphone: "default" }, monitors, []).microphone?.id, "default");
});

test("the startup entry starts hidden, packaged or not", () => {
  assert.deepEqual(loginItem(true, false, "C:\\e\\electron.exe", "C:\\my app"),
    { openAtLogin: true, path: "C:\\e\\electron.exe", args: ['"C:\\my app"', "--hidden"] });
  assert.deepEqual(loginItem(false, true, "C:\\p\\Clip.exe", "C:\\p\\app.asar").args, ["--hidden"]);
});

test("a returning user earns one retry per absence", () => {
  const d = new ReturnDetector(60, 10);
  assert.deepEqual([0, 30, 5, 61, 300, 30, 2, 1].map((s) => d.update(s)),
    [false, false, false, false, false, false, true, false]);
  d.update(100);
  d.reset();
  assert.equal(d.update(0), false);
});
