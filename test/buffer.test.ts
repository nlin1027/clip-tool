import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findEndIndex, lastIndexUpToRun, pressTarget, Segment, selectEndingAt } from "../src/buffer/select";
import { parseSegmentLine, SegmentListParser } from "../src/buffer/segmentList";
import { cleanStaleSessions, createSessionDir, removeSessionDir } from "../src/buffer/sessionDir";
import { SegmentStore } from "../src/buffer/store";

const name = (run: number, i: number) => `r${run}-seg-${String(i).padStart(8, "0")}.ts`;
const entry = (run: number, i: number) => ({ file: name(run, i), start: i, end: i + 1 });
const seg = (i: number, over: Partial<Segment> = {}): Segment => ({
  ...entry(1, i), runId: 1, epoch: 0, format: "a", endAt: 100 + i + 1, ...over,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => seg(i));

test("segment list lines are parsed, including full paths and CRLF", () => {
  assert.deepEqual(parseSegmentLine("r3-seg-00000002.ts,2.000000,3.000000\r"), { file: name(3, 2), start: 2, end: 3 });
  assert.equal(parseSegmentLine("C:\\temp\\r1-seg-00000000.ts,0.0,1.0")?.file, name(1, 0));
  for (const bad of ["", "x.ts,0,1", "r1-seg-00000000.ts,1,1", "r1-seg-00000000.ts,,1", "r1-seg-00000000.ts,0", "r1-seg-00000000.ts,a,b"]) {
    assert.equal(parseSegmentLine(bad), null, bad);
  }
});

test("lines split across pipe chunks are reassembled; unfinished lines wait", () => {
  const bad: string[] = [];
  const parser = new SegmentListParser((l) => bad.push(l));
  assert.deepEqual(parser.feed("r1-seg-00000000.ts,0.0"), []);
  assert.deepEqual(parser.feed("00000,1.000000\ngarbage\nr1-seg-00000001.ts,1.0,2.0\nr1-seg-00000002.ts,2.0,3"), [
    { file: name(1, 0), start: 0, end: 1 }, { file: name(1, 1), start: 1, end: 2 },
  ]);
  assert.deepEqual(bad, ["garbage"]);
  assert.equal(parser.feed(".5\n")[0].end, 3.5);
});

test("the end segment is the one that contains the press", () => {
  const list = many(5);
  // offset 100: media time = clock - 100. Press at 103.2 plus 0.5 margin = media 3.7.
  assert.equal(findEndIndex(list, 1, pressTarget(103.2, 100, 0.5)), 3);
  assert.equal(findEndIndex(list, 1, pressTarget(104.8, 100, 0.5)), -1, "not finished yet");
  assert.equal(findEndIndex(list, 2, 0), -1);
  assert.equal(lastIndexUpToRun([...list, seg(0, { runId: 2, file: name(2, 0) })], 1), 4);
});

test("selection covers the clip length, within one segment, or whatever exists", () => {
  const list = many(100);
  const chosen = selectEndingAt(list, 89, 60, 30);
  assert.equal(chosen.length, 60);
  assert.equal(chosen[0].start, 30);
  assert.equal(chosen[59].end, 90);
  assert.equal(selectEndingAt(list, 9, 60, 30).length, 10);
  assert.deepEqual(selectEndingAt(list, -1, 60, 30), []);
  assert.deepEqual(selectEndingAt([], 0, 60, 30), []);
});

test("segments slightly shorter than a second do not add an extra one", () => {
  const list = many(30).map((s) => ({ ...s, end: s.start + 0.99999 }));
  assert.equal(selectEndingAt(list, 29, 15, 30).length, 15);
});

test("selection bridges short restart gaps but not long ones, sleep or format changes", () => {
  const second = (over: Partial<Segment>) => [...many(3), seg(0, { runId: 2, file: name(2, 0), endAt: 110, ...over })];
  assert.equal(selectEndingAt(second({}), 3, 60, 30).length, 4);
  assert.equal(selectEndingAt(second({ endAt: 500 }), 3, 60, 30).length, 1);
  assert.equal(selectEndingAt(second({ epoch: 1 }), 3, 60, 30).length, 1);
  assert.equal(selectEndingAt(second({ format: "b" }), 3, 60, 30).length, 1);
});

function store(keep: number) {
  const removed: string[] = [];
  const s = new SegmentStore(keep, (f) => (removed.push(f), true));
  s.startRun(1, "a");
  const add = (i: number, at = i + 1) => s.add(1, entry(1, i), 50 + at);
  return { s, removed, add };
}

test("old segments are deleted as new ones arrive", () => {
  const { s, removed, add } = store(3);
  for (let i = 0; i < 6; i++) add(i);
  assert.deepEqual(s.list().map((x) => x.start), [3, 4, 5]);
  assert.deepEqual(removed, [name(1, 0), name(1, 1), name(1, 2)]);
});

test("pinned segments survive until every pin is released", () => {
  const { s, removed, add } = store(2);
  add(0);
  add(1);
  const a = s.pin(s.list());
  const b = s.pin([s.list()[0]]);
  for (let i = 2; i < 6; i++) add(i);
  assert.deepEqual(s.list().map((x) => x.start), [0, 1, 4, 5]);
  a();
  a(); // releasing twice must not release someone else's pin
  assert.deepEqual(s.list().map((x) => x.start), [0, 4, 5]);
  b();
  assert.deepEqual(s.list().map((x) => x.start), [4, 5]);
  assert.equal(removed.length, 4);
});

test("a failed deletion is retried", () => {
  let locked = true;
  const attempts: string[] = [];
  const s = new SegmentStore(1, (f) => (attempts.push(f), !locked));
  s.startRun(1, "a");
  s.add(1, entry(1, 0), 1);
  s.add(1, entry(1, 1), 2);
  locked = false;
  s.evict();
  assert.deepEqual(attempts, [name(1, 0), name(1, 0)]);
});

test("the clock offset is the smallest observed, so a late burst does not move it", () => {
  const { s, add } = store(100);
  add(0, 1.3);
  add(1, 2.1);
  add(2, 9);
  assert.ok(Math.abs(s.run(1)!.offset! - 50.1) < 1e-9);
});

const touch = (f: string) => writeFileSync(f, "x");
const later = () => Date.now() + 60000;

test("cleanup removes our session folder, including a journalled partial clip", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const clips = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const dir = createSessionDir(root);
  const partial = path.join(clips, `.cliptool-${"a".repeat(32)}.partial`);
  const innocent = path.join(clips, "holiday.mp4");
  touch(partial);
  touch(innocent);
  touch(path.join(dir, name(1, 0)));
  writeFileSync(path.join(dir, `partial-${"a".repeat(32)}.json`), JSON.stringify({ partial }));
  writeFileSync(path.join(dir, `partial-${"b".repeat(32)}.json`), JSON.stringify({ partial: innocent }));
  assert.equal(cleanStaleSessions(root, () => {}, later()), 1);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(partial), false);
  assert.equal(existsSync(innocent), true);
  unlinkSync(innocent);
  rmdirSync(clips);
  rmdirSync(root);
});

test("cleanup leaves foreign folders, foreign files and live buffers alone", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  const unmarked = path.join(root, `session-${"c".repeat(32)}`);
  mkdirSync(unmarked);
  touch(path.join(unmarked, name(1, 0)));
  const ours = createSessionDir(root);
  const foreign = path.join(ours, "notes.txt");
  touch(foreign);
  assert.equal(removeSessionDir(unmarked), false);
  assert.equal(removeSessionDir(ours), false);
  assert.equal(existsSync(foreign), true);
  assert.equal(removeSessionDir(root), false, "wrong folder name");

  unlinkSync(foreign);
  touch(path.join(ours, name(1, 0)));
  const warnings: string[] = [];
  assert.equal(cleanStaleSessions(root, (w) => warnings.push(w)), 0, "freshly written: possibly live");
  assert.equal(existsSync(ours), true);
  assert.ok(warnings.length >= 1);

  assert.equal(removeSessionDir(ours), true);
  unlinkSync(path.join(unmarked, name(1, 0)));
  rmdirSync(unmarked);
  rmdirSync(root);
});
