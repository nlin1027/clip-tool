import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Segment } from "../src/buffer/select";
import { SegmentStore } from "../src/buffer/store";
import { DEFAULT_COORDINATOR, SaveCoordinator } from "../src/saver/coordinator";
import { clipFileName, fileNameProblem, withSuffix } from "../src/saver/filename";
import { concatList, publish, saveArgs } from "../src/saver/save";

test("default clip name uses local time", () => {
  assert.equal(clipFileName(new Date(2026, 0, 5, 7, 8, 9)), "Clip 2026-01-05 07-08-09.mp4");
});

test("names Windows cannot use are rejected", () => {
  assert.equal(fileNameProblem("Clip 2026-01-05 07-08-09.mp4"), null);
  assert.equal(fileNameProblem("console.mp4"), null);
  const bad = [
    "a.mkv", ".mp4", "  .mp4", "a:b.mp4", "a/b.mp4", "a\\b.mp4", "a?.mp4", "a\u0001.mp4", "a .mp4", "a..mp4",
    "CON.mp4", "nul.mp4", "com1.mp4", "LPT9.tar.mp4", "aux .x.mp4", `${"a".repeat(252)}.mp4`,
  ];
  for (const name of bad) assert.notEqual(fileNameProblem(name), null, name);
});

test("suffixes keep the extension", () => {
  assert.equal(withSuffix("a.mp4", 1), "a.mp4");
  assert.equal(withSuffix("a.mp4", 3), "a (3).mp4");
});

function inTempFolder(work: (folder: string, partial: (text: string) => string) => void) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  try {
    work(folder, (text) => {
      const file = path.join(folder, `${text}.partial`);
      writeFileSync(file, text);
      return file;
    });
  } finally {
    for (const n of readdirSync(folder)) unlinkSync(path.join(folder, n));
    rmdirSync(folder);
  }
}

test("publishing never overwrites and leaves no temporary file", () => {
  inTempFolder((folder, partial) => {
    writeFileSync(path.join(folder, "a.mp4"), "original");
    const second = publish(partial("two"), folder, "a.mp4");
    const third = publish(partial("three"), folder, "a.mp4");
    assert.equal(path.basename(second), "a (2).mp4");
    assert.equal(path.basename(third), "a (3).mp4");
    assert.equal(readFileSync(path.join(folder, "a.mp4"), "utf8"), "original");
    assert.equal(readFileSync(third, "utf8"), "three");
    assert.deepEqual(readdirSync(folder).sort(), ["a (2).mp4", "a (3).mp4", "a.mp4"]);
  });
});

test("without hard links it still does not overwrite", () => {
  inTempFolder((folder, partial) => {
    writeFileSync(path.join(folder, "a.mp4"), "original");
    const noLinks = () => {
      throw Object.assign(new Error("no links"), { code: "ENOSYS" });
    };
    const saved = publish(partial("new"), folder, "a.mp4", noLinks);
    assert.equal(path.basename(saved), "a (2).mp4");
    assert.equal(readFileSync(path.join(folder, "a.mp4"), "utf8"), "original");
  });
});

const segment = (i: number): Segment => ({
  file: `r1-seg-${String(i).padStart(8, "0")}.ts`, runId: 1, epoch: 0, format: "a", start: i, end: i + 1, endAt: i + 1,
});

test("concat list names the segments with their durations; the join is a stream copy", () => {
  assert.equal(concatList([segment(0)]), "ffconcat version 1.0\nfile 'r1-seg-00000000.ts'\nduration 1.000000\n");
  const args = saveArgs("list.txt", "out.partial");
  assert.equal(args[args.indexOf("-c") + 1], "copy");
  assert.equal(args[args.indexOf("-movflags") + 1], "+faststart");
  assert.ok(args.includes("-n"));
});

function rig(waitMs = 5000) {
  const deleted = new Set<string>();
  const store = new SegmentStore(8, (f) => (deleted.add(f), true));
  store.startRun(1, "a");
  const add = (i: number) => store.add(1, segment(i), i + 1); // offset 0: media time is clock time
  const written: Segment[][] = [];
  const saves = new SaveCoordinator(
    store,
    async (segments) => {
      assert.ok(segments.every((s) => !deleted.has(s.file)), "a segment in use was deleted");
      written.push([...segments]);
      await new Promise((r) => setTimeout(r, 5));
      return `clip${written.length}`;
    },
    { ...DEFAULT_COORDINATOR, clipSeconds: 5, waitMs },
  );
  return { store, add, saves, written, deleted };
}

test("a save waits for the segment containing the press", async () => {
  const r = rig();
  for (let i = 0; i < 8; i++) r.add(i);
  const result = r.saves.save(8.2, new Date(), 1);
  r.add(8); // ends at 9, past 8.2 + margin
  const done = await result;
  assert.equal(done.complete, true);
  assert.equal(done.seconds, 5);
  assert.deepEqual(r.written[0].map((s) => s.start), [4, 5, 6, 7, 8]);
});

test("several quick saves each get their footage, even while newer segments arrive", async () => {
  const r = rig();
  for (let i = 0; i < 8; i++) r.add(i);
  const results = [8.1, 8.2, 8.3].map((at) => r.saves.save(at, new Date(), 1));
  for (let i = 8; i < 30; i++) r.add(i);
  await Promise.all(results);
  for (const clip of r.written) assert.deepEqual(clip.map((s) => s.start), [4, 5, 6, 7, 8]);
  assert.equal(r.store.list().length, 8, "pins were released");
});

test("a save resolves with what exists when the run ends, times out, or none is live", async () => {
  const ended = rig();
  for (let i = 0; i < 3; i++) ended.add(i);
  const a = ended.saves.save(3.5, new Date(), 1);
  ended.store.endRun(1);
  assert.deepEqual([(await a).complete, (await a).seconds], [false, 3]);

  const silent = rig(20);
  silent.add(0);
  assert.equal((await silent.saves.save(30, new Date(), 1)).complete, false);

  const idle = rig();
  idle.add(0);
  assert.equal((await idle.saves.save(30, new Date(), null)).seconds, 1);
});

test("a failed write releases its pins and does not block later saves", async () => {
  const store = new SegmentStore(2, () => true);
  store.startRun(1, "a");
  store.add(1, segment(0), 1);
  let calls = 0;
  const saves = new SaveCoordinator(store, async () => {
    if (++calls === 1) throw new Error("disk full");
    return "ok";
  }, { ...DEFAULT_COORDINATOR, clipSeconds: 2 });
  const first = saves.save(0, new Date(), null);
  const second = saves.save(0, new Date(), null);
  await assert.rejects(first, /disk full/);
  assert.equal((await second).path, "ok");
  for (let i = 1; i < 5; i++) store.add(1, segment(i), i + 1);
  assert.equal(store.list().length, 2);
});
