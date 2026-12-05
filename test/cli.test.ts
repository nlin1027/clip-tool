import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { estimatedMegabytes, parseRecordOptions } from "../src/cli/options";
import { BoundedLog } from "../src/log";
import { parseHotkey } from "../src/platform/hotkey";
import { hotkeyProblem, parseHelperLine } from "../src/platform/winHelper";
import { buildBufferArgs } from "../src/recorder/args";

const flags = (o: Record<string, string> = {}) => new Map(Object.entries(o));

test("defaults match the spec", () => {
  const o = parseRecordOptions(flags());
  assert.deepEqual(
    [o.clipSeconds, o.fps, o.resolution, o.bitrateKbps, o.hotkey.label, o.folder],
    [60, 30, { width: 1280, height: 720 }, 5000, "Alt+F10", undefined],
  );
});

test("options are validated", () => {
  const o = parseRecordOptions(flags({ length: "10m", fps: "60", resolution: "native", bitrate: "8M" }));
  assert.deepEqual([o.clipSeconds, o.resolution, o.bitrateKbps], [600, "native", 8000]);
  assert.equal(parseRecordOptions(flags({ length: "15" })).clipSeconds, 15);
  const bad: Record<string, string>[] = [
    { length: "14" }, { length: "601" }, { length: "x" }, { fps: "45" }, { resolution: "4k" },
    { resolution: "toString" }, { bitrate: "5" }, { folder: "" }, { nope: "1" },
  ];
  for (const b of bad) assert.throws(() => parseRecordOptions(flags(b)), JSON.stringify(b));
  assert.equal(estimatedMegabytes(5000, 60), 37.5);
});

test("hotkeys are parsed to Win32 codes", () => {
  assert.deepEqual(parseHotkey("alt+f10"), { modifiers: 1, vk: 0x79, label: "Alt+F10" });
  assert.deepEqual(parseHotkey("Ctrl+Shift+S"), { modifiers: 6, vk: 0x53, label: "Ctrl+Shift+S" });
  assert.equal(parseHotkey("F9").modifiers, 0);
  for (const bad of ["S", "Alt+", "Alt+Alt+F1", "Hyper+F1", "Alt+F25", "Alt+constructor"]) {
    assert.throws(() => parseHotkey(bad), bad);
  }
});

test("helper messages are parsed strictly; a taken hotkey is explained", () => {
  assert.deepEqual(parseHelperLine('{"event":"ready","hotkeyError":1409}'), { type: "ready", hotkeyError: 1409 });
  assert.deepEqual(parseHelperLine('{"event":"hotkey"}'), { type: "event", event: "hotkey" });
  assert.equal(parseHelperLine('{"event":"format"}'), null);
  assert.equal(parseHelperLine("noise"), null);
  assert.equal(hotkeyProblem("Alt+F10", 0), null);
  assert.match(hotkeyProblem("Alt+F10", 1409)!, /NVIDIA/);
});

test("buffer capture writes 1 s TS segments and announces them on stdout", () => {
  const args = buildBufferArgs({
    pipeline: "gfxcapture", encoder: "h264_nvenc", monitor: { hmonitor: "1" }, width: 1280, height: 720,
    fps: 30, bitrateKbps: 5000, keyframeSeconds: 1, output: "r1-seg-%08d.ts",
  });
  const value = (f: string) => args[args.indexOf(f) + 1];
  assert.equal(value("-f"), "segment");
  assert.equal(value("-segment_list"), "pipe:1");
  assert.equal(value("-segment_time"), "1");
  assert.equal(value("-g"), "30");
  assert.equal(args[args.length - 1], "r1-seg-%08d.ts");
  assert.doesNotMatch(value("-filter_complex"), /hwdownload|,scale=/);
});

test("the log stays within its bound", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const file = path.join(dir, "r.log");
  const log = new BoundedLog(file, 500);
  for (let i = 0; i < 100; i++) log.write(`line ${i}`);
  assert.ok(statSync(file).size <= 500);
  assert.ok(statSync(`${file}.1`).size <= 500);
  assert.match(readFileSync(file, "utf8"), /line 99/);
  unlinkSync(file);
  unlinkSync(`${file}.1`);
  rmdirSync(dir);
});
