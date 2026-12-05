import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { captureKey, clipMegabytes, DEFAULT_SETTINGS, parseSettings, readSettings, Settings } from "../src/settings/schema";
import { SettingsStore } from "../src/settings/store";

test("defaults match the spec table", () => {
  const d = DEFAULT_SETTINGS;
  assert.deepEqual(
    [d.resolution, d.fps, d.clipSeconds, d.bitrateKbps, d.encoder, d.monitor, d.clipsFolder, d.hotkey,
      d.systemAudio, d.microphone, d.startWithWindows, d.recordOnLaunch],
    ["720p", 30, 60, 5000, "auto", null, null, "Alt+F10", true, null, false, true],
  );
});

test("valid settings survive a round trip", () => {
  const settings: Settings = {
    ...DEFAULT_SETTINGS, resolution: "native", fps: 60, clipSeconds: 600, bitrateKbps: 12000, encoder: "software",
    monitor: { id: "\\\\?\\DISPLAY#A", device: "\\\\.\\DISPLAY2", label: "DISPLAY2" }, clipsFolder: "D:\\Clips",
    hotkey: "Ctrl+Alt+F9", microphone: { id: "{0.0.1}", name: "Mic" }, audioOffsetMs: -40, startWithWindows: true,
  };
  assert.deepEqual(parseSettings(JSON.stringify(settings)), { settings, warnings: [] });
});

test("a corrupt file gives the defaults and a warning", () => {
  for (const bad of ["", "{", "null", "[1]", "42"]) {
    const loaded = parseSettings(bad);
    assert.deepEqual(loaded.settings, DEFAULT_SETTINGS, bad);
    assert.equal(loaded.warnings.length, 1, bad);
  }
});

test("invalid fields fall back one by one; missing ones silently", () => {
  const loaded = readSettings({
    fps: 45, clipSeconds: 14, bitrateKbps: "5000", encoder: "x264", resolution: "toString", hotkey: "S",
    clipsFolder: "relative\\path", monitor: { id: 1 }, microphone: { id: "off", name: "" }, audioOffsetMs: 2001,
    systemAudio: "yes", recordOnLaunch: false, unknown: 1,
  });
  assert.deepEqual(loaded.settings, { ...DEFAULT_SETTINGS, recordOnLaunch: false });
  assert.equal(loaded.warnings.length, 11);
});

test("older and newer files are migrated", () => {
  assert.deepEqual(readSettings({ fps: 60 }), { settings: { ...DEFAULT_SETTINGS, fps: 60 }, warnings: [] });
  const newer = readSettings({ version: 99, fps: 60 });
  assert.equal(newer.settings.version, 1);
  assert.match(newer.warnings[0], /newer version/);
  assert.equal(readSettings({ hotkey: "alt+f9" }).settings.hotkey, "Alt+F9");
});

test("only capture settings reset the buffer", () => {
  const key = captureKey(DEFAULT_SETTINGS);
  const same: Partial<Settings>[] = [
    { hotkey: "F9" }, { clipsFolder: "D:\\x" }, { startWithWindows: true }, { recordOnLaunch: false },
    { saveSound: false }, { notification: true },
  ];
  for (const change of same) assert.equal(captureKey({ ...DEFAULT_SETTINGS, ...change }), key, JSON.stringify(change));
  const different: Partial<Settings>[] = [
    { resolution: "1080p" }, { fps: 60 }, { clipSeconds: 30 }, { bitrateKbps: 6000 }, { encoder: "nvenc" },
    { monitor: { id: "a", device: "b", label: "c" } }, { systemAudio: false },
    { microphone: { id: "default", name: "d" } }, { audioOffsetMs: 10 },
  ];
  for (const change of different) assert.notEqual(captureKey({ ...DEFAULT_SETTINGS, ...change }), key, JSON.stringify(change));
});

test("the size estimate includes audio only when recording it", () => {
  assert.equal(clipMegabytes({ ...DEFAULT_SETTINGS, systemAudio: false }), 37.5);
  assert.equal(clipMegabytes(DEFAULT_SETTINGS), 38.7);
});

test("the store replaces the file whole and keeps a corrupt one aside", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const file = path.join(dir, "settings.json");
  const store = new SettingsStore(file);
  assert.deepEqual(store.load(), { settings: DEFAULT_SETTINGS, warnings: [] });
  store.save({ ...DEFAULT_SETTINGS, fps: 60 });
  store.save({ ...DEFAULT_SETTINGS, fps: 60, clipSeconds: 90 });
  assert.equal(store.load().settings.clipSeconds, 90);
  assert.ok(!existsSync(`${file}.tmp`));
  writeFileSync(file, "{ truncated");
  const loaded = store.load();
  assert.deepEqual(loaded.settings, DEFAULT_SETTINGS);
  assert.match(loaded.warnings[0], /corrupt/);
  assert.equal(readFileSync(`${file}.bad`, "utf8"), "{ truncated");
  unlinkSync(file);
  unlinkSync(`${file}.bad`);
  rmdirSync(dir);
});
