import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beepOnsets, driftPerHour, flashOnsets, matchOffsets, median, parseLumaLog, toneProblems } from "../src/audio/analysis";
import { AudioHealth, AudioStatus, audioPipeName, helperArgs, parseAudioLine } from "../src/audio/protocol";
import { AUDIO_FORMAT, Segment } from "../src/buffer/select";
import { createSessionDir, removeSessionDir } from "../src/buffer/sessionDir";
import { SegmentStore } from "../src/buffer/store";
import { parseRecordOptions } from "../src/cli/options";
import { buildBufferArgs, BufferOptions, videoClockFilter } from "../src/recorder/args";
import { concatProtocolUrl, contiguousGroups, groupList, saveArgs } from "../src/saver/save";

const base: BufferOptions = {
  pipeline: "gfxcapture", encoder: "h264_nvenc", monitor: { hmonitor: "1" }, width: 1280, height: 720,
  fps: 30, bitrateKbps: 5000, keyframeSeconds: 1, output: "r1-seg-%08d.ts",
};
const audio = { pipe: audioPipeName("abc"), t0Us: 1764900000000000, offsetMs: 0 };
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("without audio the capture arguments are those of milestone 2", () => {
  const args = buildBufferArgs(base);
  assert.ok(!args.includes("-i"));
  assert.ok(!args.includes("-c:a"));
  assert.doesNotMatch(value(args, "-filter_complex"), /setpts|settb/);
});

test("audio comes from the pipe and video is moved onto its time origin before the rate filter", () => {
  const args = buildBufferArgs({ ...base, audio });
  assert.equal(value(args, "-i"), "\\\\.\\pipe\\clip-tool-audio-abc");
  assert.ok(args.indexOf("-i") < args.indexOf("-filter_complex"));
  assert.equal(value(args, "-c:a"), "aac");
  assert.ok(args.includes("0:a"));
  assert.ok(!args.includes("-itsoffset"));
  const graph = value(args, "-filter_complex");
  assert.match(graph, /resize_mode=scale_aspect,settb=AVTB,setpts='PTS\+.*RTCTIME-1764900000000000-PTS.*',fps=30,/);
  assert.doesNotMatch(graph, /hwdownload/);
});

test("the audio offset is applied to the audio input", () => {
  const args = buildBufferArgs({ ...base, audio: { ...audio, offsetMs: -45 } });
  assert.equal(value(args, "-itsoffset"), "-0.045");
  assert.ok(args.indexOf("-itsoffset") < args.indexOf("-i"));
  assert.throws(() => buildBufferArgs({ ...base, audio: { ...audio, offsetMs: 5000 } }));
  assert.throws(() => videoClockFilter(1.5));
});

test("audio options default to system audio only", () => {
  const parse = (o: Record<string, string> = {}) => parseRecordOptions(new Map(Object.entries(o))).audio;
  assert.deepEqual(parse(), { systemAudio: true, mic: null, offsetMs: 0 });
  assert.deepEqual(parse({ "system-audio": "off", mic: "default", "av-offset-ms": "-30" }),
    { systemAudio: false, mic: "default", offsetMs: -30 });
  assert.equal(parse({ mic: "{0.0.1.00000000}.{abc}" }).mic, "{0.0.1.00000000}.{abc}");
  const bad: Record<string, string>[] = [{ "system-audio": "yes" }, { mic: "" }, { "av-offset-ms": "x" }, { "av-offset-ms": "3000" }];
  for (const b of bad) assert.throws(() => parse(b), JSON.stringify(b));
});

test("helper command line", () => {
  assert.deepEqual(helperArgs({ systemAudio: false, mic: "default" }, "p", 5, 7),
    ["--pipe=p", "--t0-us=5", "--parent=7", "--system=off", "--mic=default"]);
});

const status = (written: number, connected = true): AudioStatus => ({
  type: "status", connected, frames: written, written, mic: null,
  system: { active: true, ppm: 1.5, resyncs: 0, dropped: 0 },
});

test("helper messages are parsed strictly", () => {
  assert.deepEqual(parseAudioLine('{"type":"ready"}'), { type: "ready" });
  assert.deepEqual(parseAudioLine(JSON.stringify(status(48000))), status(48000));
  assert.deepEqual(parseAudioLine('{"type":"warning","message":"gone"}'), { type: "warning", message: "gone" });
  assert.deepEqual(parseAudioLine('{"type":"device","id":"{a}","name":"Mic \\"x\\"","default":true}'),
    { type: "device", device: { id: "{a}", name: 'Mic "x"', isDefault: true } });
  for (const bad of ["", "text", "null", '{"type":"warning"}', '{"type":"device","id":"","name":"x"}',
    '{"type":"status","connected":true,"frames":1}', '{"type":"other"}']) {
    assert.equal(parseAudioLine(bad), null, bad);
  }
});

test("a silent helper or a stream FFmpeg stops taking is a problem", () => {
  const h = new AudioHealth(0, 100);
  h.status(status(0, false), 90);
  assert.equal(h.problem(180), null, "not connected yet: the capture stall limit applies");
  assert.match(h.problem(200)!, /stopped reporting/);
  h.status(status(100), 200);
  h.status(status(200), 280);
  assert.equal(h.problem(300), null);
  h.status(status(200), 350);
  h.status(status(200), 420);
  assert.match(h.problem(430)!, /stopped flowing/);
});

const seg = (run: number, i: number): Segment => ({
  file: `r${run}-seg-${String(i).padStart(8, "0")}.ts`, runId: run, epoch: 0, format: `a${AUDIO_FORMAT}`,
  start: i, end: i + 1, endAt: i + 1,
});

test("segments of one run are joined as one stream; restarts and holes split it", () => {
  const list = [seg(1, 3), seg(1, 4), seg(1, 6), seg(2, 7), seg(2, 8)];
  const groups = contiguousGroups(list);
  assert.deepEqual(groups.map((g) => g.map((s) => s.start)), [[3, 4], [6], [7, 8]]);
  assert.equal(concatProtocolUrl(groups[0]), "concat:r1-seg-00000003.ts|r1-seg-00000004.ts");
  assert.equal(groupList(["a.ts", "b.ts", "c.ts"], groups),
    "ffconcat version 1.0\nfile 'a.ts'\nduration 2.000000\nfile 'b.ts'\nduration 1.000000\nfile 'c.ts'\nduration 2.000000\n");
  const args = saveArgs("concat:x|y", "out", null);
  assert.ok(!args.includes("-f") || args[args.indexOf("-f") + 1] === "mp4");
  assert.equal(value(args, "-c"), "copy");
});

test("a ten-minute clip still fits on a Windows command line", () => {
  const many = Array.from({ length: 610 }, (_, i) => seg(999, 100000 + i));
  assert.ok(concatProtocolUrl(many).length < 20000);
});

test("a skipped segment sets the run's timing and is deleted", () => {
  const removed: string[] = [];
  const store = new SegmentStore(10, (f) => (removed.push(f), true));
  store.startRun(1, "a");
  store.skip(1, { file: "r1-seg-00000000.ts", start: 0.4, end: 1 }, 5);
  assert.deepEqual([store.list().length, store.run(1)!.offset, store.run(1)!.lastEnd], [0, 4, 1]);
  assert.deepEqual(removed, ["r1-seg-00000000.ts"]);
});

test("cleanup also removes joined streams left by a crashed save", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const dir = createSessionDir(root);
  writeFileSync(path.join(dir, `join-${"a".repeat(32)}-0.ts`), "x");
  assert.equal(removeSessionDir(dir), true);
  assert.equal(existsSync(dir), false);
  rmdirSync(root);
});

test("flash frames are read from the metadata log", () => {
  const log = "frame:0    pts:0       pts_time:0\nlavfi.signalstats.YAVG=16\nframe:1 pts:3000 pts_time:0.033333\r\n" +
    "lavfi.signalstats.YAVG=234.5\n";
  const frames = parseLumaLog(log);
  assert.deepEqual(frames, [{ time: 0, luma: 16 }, { time: 0.033333, luma: 234.5 }]);
  assert.deepEqual(flashOnsets(frames), [0.033333]);
  const f = (luma: number, time: number) => ({ time, luma });
  assert.deepEqual(flashOnsets([f(235, 0), f(16, 1), f(120, 2), f(235, 3), f(235, 4), f(16, 5), f(200, 6)]), [3, 6]);
});

test("beeps are found and paired with flashes; offset and drift are computed", () => {
  const rate = 1000;
  const samples = new Float32Array(6000);
  for (const at of [1040, 3040, 5040]) for (let i = 0; i < 60; i++) samples[at + i] = i % 2 ? -0.05 : 0.05;
  const beeps = beepOnsets(samples, rate);
  assert.deepEqual(beeps, [1.04, 3.04, 5.04]);
  const offsets = matchOffsets([1, 3, 4, 5.06], beeps);
  assert.deepEqual(offsets.map((o) => Math.round(o.ms)), [40, 40, -20]);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.ok(Number.isNaN(median([])));
  assert.ok(Math.abs(driftPerHour([{ seconds: 0, ms: 10 }, { seconds: 1800, ms: 15 }, { seconds: 3600, ms: 20 }]) - 10) < 1e-9);
  assert.ok(Number.isNaN(driftPerHour([{ seconds: 5, ms: 1 }])));
});

function sine(seconds: number): Float32Array {
  return Float32Array.from({ length: seconds * 48000 }, (_, i) => 0.05 * Math.sin((2 * Math.PI * 440 * i) / 48000));
}

test("a clean tone passes; a hole and a jump are reported where they are", () => {
  const clean = toneProblems(sine(3), 48000, 440);
  assert.deepEqual([clean.dropouts, clean.clicks], [[], []]);
  const holed = sine(3);
  holed.fill(0, 48000, 48960);
  const a = toneProblems(holed, 48000, 440);
  assert.ok(a.dropouts.some((t) => Math.abs(t - 1) < 0.02), String(a.dropouts));
  // 25 samples cut out: the phase jumps.
  const whole = sine(3);
  const cut = Float32Array.from([...whole.subarray(0, 72000), ...whole.subarray(72025)]);
  const b = toneProblems(cut, 48000, 440);
  assert.ok(b.clicks.some((t) => Math.abs(t - 1.5) < 0.01), String(b.clicks));
  assert.equal(toneProblems(new Float32Array(48000), 48000, 440).seconds, 0);
});
