import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClipItem } from "../src/ipc/contract";
import { validateClipId, validateClipIds, validateClipTitle, validateQuery } from "../src/ipc/validate";
import { ClipMeta, selectEvictions, ThumbnailCache } from "../src/library/cache";
import { cacheKey, clipPath, scanFolder, statClip } from "../src/library/files";
import { parseProbe } from "../src/library/generate";
import { Library, LibraryHost } from "../src/library/library";
import { CHUNK_BYTES, MediaServer, parseMediaUrl } from "../src/library/media";
import { isClipName, nameFromTitle } from "../src/library/names";
import { matchesQuery, selectClips } from "../src/library/query";
import { parseRange } from "../src/library/range";
import { LOCKED_MESSAGE, renameClipFile, RenameOps, renameOps } from "../src/library/rename";
import { Job, Thumbnailer } from "../src/library/thumbnailer";
import { Debouncer, FolderWatcher, Timers } from "../src/library/watcher";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function eventually(test: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (await test()) return;
    await sleep(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function inTempFolder(work: (folder: string, file: (name: string, text?: string) => string) => unknown): Promise<void> {
  const folder = mkdtempSync(path.join(os.tmpdir(), "clip-library-test-"));
  try {
    await work(folder, (name, text = name) => {
      const full = path.join(folder, name);
      writeFileSync(full, text);
      return full;
    });
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const read = (folder: string, name: string) => readFileSync(path.join(folder, name), "utf8");
const names = (folder: string) => readdirSync(folder).sort();
const failing = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

test("typed names become file names, or are refused with a reason", () => {
  const folder = "C:\\clips";
  assert.equal(nameFromTitle(folder, "Nice shot"), "Nice shot.mp4");
  assert.equal(nameFromTitle(folder, "Nice shot.MP4"), "Nice shot.mp4");
  assert.equal(nameFromTitle(folder, "v1.2 win \u{1F600}"), "v1.2 win \u{1F600}.mp4");
  const bad = [
    "", "   ", "a:b", "a/b", "a\\b", "..\\up", "a|b", "a\"b", "a<b", "a>b", "a*b", "a?b", "tab\there", "end.", "end ",
    "x.mp4 ", "CON", "con", "NUL.old", "COM7", "lpt1", "CONIN$", "conout$", ".cliptool-x", "half \ud800", "a".repeat(252),
  ];
  for (const title of bad) assert.throws(() => nameFromTitle(folder, title), Error, JSON.stringify(title));
});

test("a name may not push the full path past what Windows allows", () => {
  const folder = `C:\\${"d".repeat(200)}`;
  // 3 + 200 + 1 separator + title + 4 = 259
  assert.equal(nameFromTitle(folder, "a".repeat(51)).length, 55);
  assert.throws(() => nameFromTitle(folder, "a".repeat(52)), /too long for this folder/);
});

test("only clips directly inside the folder are accepted", async () => {
  assert.ok(isClipName("a.mp4") && isClipName("A.MP4"));
  for (const name of [".mp4", "a.mkv", "a.mp4.partial", `.cliptool-${"0".repeat(32)}.partial`, ".cliptool-x.mp4", "d\\a.mp4"]) {
    assert.ok(!isClipName(name), name);
  }
  await inTempFolder(async (folder, file) => {
    for (const name of ["..\\a.mp4", "../a.mp4", "sub\\a.mp4", "C:\\Windows\\a.mp4", "C:a.mp4", "a.mp4:stream.mp4", "..", "a.txt"]) {
      assert.throws(() => clipPath(folder, name), Error, name);
    }
    file("real.mp4");
    mkdirSync(path.join(folder, "folder.mp4"));
    mkdirSync(path.join(folder, "elsewhere"));
    // A junction needs no special rights.
    symlinkSync(path.join(folder, "elsewhere"), path.join(folder, "link.mp4"), "junction");
    assert.equal((await statClip(folder, "real.mp4")).size, "real.mp4".length);
    await assert.rejects(statClip(folder, "folder.mp4"), /ordinary file/);
    await assert.rejects(statClip(folder, "link.mp4"), /ordinary file/);
    await assert.rejects(statClip(folder, "gone.mp4"), /no longer exists/);
    file("notes.txt");
    file(`.cliptool-${"0".repeat(32)}.partial`);
    const scan = await scanFolder(folder);
    assert.deepEqual([scan.files.map((f) => f.name), scan.problem], [["real.mp4"], null]);
    assert.match((await scanFolder(path.join(folder, "missing"))).problem!, /does not exist/);
    assert.match((await scanFolder(path.join(folder, "real.mp4"))).problem!, /not a folder|cannot be read/);
  });
});

test("renaming moves the file and never overwrites another", async () => {
  await inTempFolder(async (folder, file) => {
    file("a.mp4", "A");
    file("b.mp4", "B");
    await renameClipFile(folder, "a.mp4", "c.mp4");
    assert.deepEqual(names(folder), ["b.mp4", "c.mp4"]);
    await assert.rejects(renameClipFile(folder, "c.mp4", "b.mp4"), /already exists/);
    await assert.rejects(renameClipFile(folder, "c.mp4", "B.mp4"), /already exists/);
    assert.deepEqual([read(folder, "b.mp4"), read(folder, "c.mp4")], ["B", "A"]);
    mkdirSync(path.join(folder, "dir.mp4"));
    await assert.rejects(renameClipFile(folder, "c.mp4", "dir.mp4"), /already exists/);
    await assert.rejects(renameClipFile(folder, "missing.mp4", "new.mp4"), /no longer exists/);
    await assert.rejects(renameClipFile(folder, "c.mp4", "..\\out.mp4"), /not a clip/);
    assert.deepEqual(names(folder), ["b.mp4", "c.mp4", "dir.mp4"]);
  });
});

test("a change of case only works", async () => {
  await inTempFolder(async (folder, file) => {
    file("clip.mp4", "A");
    await renameClipFile(folder, "clip.mp4", "CLIP.mp4");
    assert.deepEqual(names(folder), ["CLIP.mp4"]);
    assert.equal(read(folder, "CLIP.mp4"), "A");
  });
});

test("a target created at the last moment survives", async () => {
  await inTempFolder(async (folder, file) => {
    file("a.mp4", "A");
    const ops: RenameOps = {
      ...renameOps,
      claim(target) {
        writeFileSync(target, "someone else's");
        renameOps.claim(target);
      },
    };
    await assert.rejects(renameClipFile(folder, "a.mp4", "b.mp4", ops), /already exists/);
    assert.deepEqual([read(folder, "a.mp4"), read(folder, "b.mp4")], ["A", "someone else's"]);
  });
});

test("a locked file gives a clear error and leaves no placeholder; a brief lock is waited out", async () => {
  await inTempFolder(async (folder, file) => {
    file("a.mp4", "A");
    let tries = 0;
    const locked: RenameOps = { ...renameOps, wait: async () => {}, move: () => (tries++, failing("EBUSY")()) };
    await assert.rejects(renameClipFile(folder, "a.mp4", "b.mp4", locked), (e: Error) => e.message === LOCKED_MESSAGE);
    assert.equal(tries, 4);
    assert.deepEqual(names(folder), ["a.mp4"]);
    await assert.rejects(renameClipFile(folder, "a.mp4", "A.mp4", locked), /in use/);
    let once = true;
    const brief: RenameOps = {
      ...renameOps, wait: async () => {},
      move(from, to) {
        if (once) {
          once = false;
          failing("EPERM")();
        }
        renameOps.move(from, to);
      },
    };
    await renameClipFile(folder, "a.mp4", "b.mp4", brief);
    assert.deepEqual([names(folder), read(folder, "b.mp4")], [["b.mp4"], "A"]);
  });
});

test("range requests", () => {
  assert.deepEqual(parseRange(null, 100), { status: 200 });
  assert.deepEqual(parseRange("bytes=0-", 100), { status: 206, start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=10-19", 100), { status: 206, start: 10, end: 19 });
  assert.deepEqual(parseRange("bytes=90-1000", 100), { status: 206, start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-10", 100), { status: 206, start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-1000", 100), { status: 206, start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=99-99", 100), { status: 206, start: 99, end: 99 });
  for (const header of ["bytes=100-", "bytes=200-300", "bytes=-0"]) assert.deepEqual(parseRange(header, 100), { status: 416 }, header);
  assert.deepEqual(parseRange("bytes=0-", 0), { status: 416 });
  for (const header of ["bytes=-", "bytes=5-2", "bytes=0-1,4-5", "items=0-1", "bytes=a-b", ""]) {
    assert.deepEqual(parseRange(header, 100), { status: 200 }, header);
  }
});

test("media URLs carry ids, never paths", () => {
  const id = "0123456789abcdef01234567";
  assert.deepEqual(parseMediaUrl(`clip-media://clip/${id}?v=1`), { kind: "clip", id });
  assert.deepEqual(parseMediaUrl(`clip-media://thumb/${id}`), { kind: "thumb", id });
  for (const url of [
    `file://clip/${id}`, `clip-media://other/${id}`, "clip-media://clip/C:/Windows/a.mp4", "clip-media://clip/..%2F..%2Fa.mp4",
    `clip-media://clip/${id}/more`, "clip-media://clip/", "not a url",
  ]) assert.equal(parseMediaUrl(url), null, url);
  assert.equal(validateClipId(id), id);
  for (const bad of [null, 1, "", "C:\\a.mp4", `${id}0`, id.toUpperCase()]) assert.throws(() => validateClipId(bad), Error, String(bad));
  assert.deepEqual(validateClipIds([id]), [id]);
  assert.throws(() => validateClipIds(id));
  assert.throws(() => validateClipIds(Array(201).fill(id)));
  assert.throws(() => validateQuery("x".repeat(201)));
  assert.throws(() => validateClipTitle(5));
});

test("media is served whole or in ranges, and can be taken away", async () => {
  await inTempFolder(async (folder) => {
    const content = Buffer.alloc(CHUNK_BYTES * 4 + 123);
    for (let i = 0; i < content.length; i++) content[i] = i % 251;
    const full = path.join(folder, "a.mp4");
    writeFileSync(full, content);
    const id = "a".repeat(24);
    const media = new MediaServer(async (_kind, wanted) => (wanted === id ? { file: full, size: content.length } : null));
    const get = (range?: string, method = "GET", which = id) => media.handle({
      url: `clip-media://clip/${which}`, method, headers: { get: (n: string) => (n === "range" ? range ?? null : null) },
    });

    const whole = await get();
    assert.equal(whole.status, 200);
    assert.ok(Buffer.from(await whole.arrayBuffer()).equals(content));
    const part = await get(`bytes=${CHUNK_BYTES - 5}-${CHUNK_BYTES + 4}`);
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes ${CHUNK_BYTES - 5}-${CHUNK_BYTES + 4}/${content.length}`);
    assert.equal(part.headers.get("content-length"), "10");
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(content.subarray(CHUNK_BYTES - 5, CHUNK_BYTES + 5)));
    assert.equal((await get(`bytes=${content.length}-`)).status, 416);
    const head = await get(undefined, "HEAD");
    assert.deepEqual([head.status, head.headers.get("content-length"), head.body], [200, String(content.length), null]);
    assert.equal((await get(undefined, "POST")).status, 405);
    assert.equal((await get(undefined, "GET", "b".repeat(24))).status, 404);
    assert.equal(media.openStreams, 0);

    const open = (await get("bytes=0-")).body!.getReader();
    await open.read();
    await media.block(id);
    await assert.rejects(async () => {
      while (!(await open.read()).done);
    });
    assert.equal(media.openStreams, 0);
    assert.equal((await get()).status, 404, "refused while blocked");
    media.unblock(id);
    const again = (await get()).body!;
    await again.cancel();
    assert.equal(media.openStreams, 0);
  });
});

test("the grid is newest first and searched by name", () => {
  const clips = [
    { name: "Clip 2026-01-01 10-00-00", modified: 1 }, { name: "Ace on Dust", modified: 3 },
    { name: "Filler 2", modified: 2 }, { name: "Filler 10", modified: 2 },
  ];
  assert.deepEqual(selectClips(clips, "").map((c) => c.name), ["Ace on Dust", "Filler 10", "Filler 2", "Clip 2026-01-01 10-00-00"]);
  assert.deepEqual(selectClips(clips, "  dust ACE ").map((c) => c.name), ["Ace on Dust"]);
  assert.deepEqual(selectClips(clips, "nothing"), []);
  assert.ok(matchesQuery("Ünïcode Win", "ünï win"));
});

test("cache keys follow the content, not the name", async () => {
  const identity = { dev: 1n, ino: 5n, size: 100n, mtimeNs: 7n };
  const key = cacheKey(identity, "C:\\c\\a.mp4");
  assert.match(key, /^[0-9a-f]{40}$/);
  assert.equal(cacheKey(identity, "C:\\c\\b.mp4"), key);
  for (const change of [{ size: 101n }, { mtimeNs: 8n }, { ino: 6n }, { dev: 2n }]) {
    assert.notEqual(cacheKey({ ...identity, ...change }, "C:\\c\\a.mp4"), key);
  }
  const noIndex = { ...identity, ino: 0n };
  assert.notEqual(cacheKey(noIndex, "C:\\c\\a.mp4"), cacheKey(noIndex, "C:\\c\\b.mp4"));
  assert.equal(cacheKey(noIndex, "C:\\c\\a.mp4"), cacheKey(noIndex, "c:\\C\\A.mp4"));
  await inTempFolder(async (folder, file) => {
    const full = file("a.mp4", "A");
    const before = (await statClip(folder, "a.mp4")).key;
    renameSync(full, path.join(folder, "b.mp4"));
    assert.equal((await statClip(folder, "b.mp4")).key, before);
    utimesSync(path.join(folder, "b.mp4"), new Date(1000), new Date(1000));
    assert.notEqual((await statClip(folder, "b.mp4")).key, before);
  });
});

test("the thumbnail cache is bounded and deletes only its own files", async () => {
  const entries = [{ key: "a", bytes: 10, usedMs: 3 }, { key: "b", bytes: 10, usedMs: 1 }, { key: "c", bytes: 10, usedMs: 2 }];
  assert.deepEqual(selectEvictions(entries, { maxEntries: 5, maxBytes: 100 }), []);
  assert.deepEqual(selectEvictions(entries, { maxEntries: 1, maxBytes: 100 }), ["b", "c"]);
  assert.deepEqual(selectEvictions(entries, { maxEntries: 5, maxBytes: 20 }), ["b"]);
  assert.deepEqual(selectEvictions(entries, { maxEntries: 2, maxBytes: 100 }, new Set(["b"])), ["c"]);
  await inTempFolder(async (folder, file) => {
    const cache = new ThumbnailCache(folder, { maxEntries: 1, maxBytes: 1000000 });
    const meta: ClipMeta = { duration: 3, width: 320, height: 180, thumbnail: true };
    const [one, two] = ["1".repeat(40), "2".repeat(40)];
    for (const key of [one, two]) {
      writeFileSync(cache.tempFile(key), "jpg");
      await cache.put(key, meta);
    }
    for (const n of [`${one}.json`, `${one}.jpg`]) utimesSync(path.join(folder, n), new Date(1000), new Date(1000));
    file("keep.txt");
    assert.deepEqual(await new ThumbnailCache(folder).get(two), meta);
    assert.equal(await cache.prune(), 1);
    assert.deepEqual(names(folder), [`${two}.jpg`, `${two}.json`, "keep.txt"]);
    assert.equal(await cache.get(one), null);
    unlinkSync(cache.thumbFile(two));
    assert.equal(await new ThumbnailCache(folder).get(two), null, "a lost picture is made again");
  });
});

test("ffprobe output", () => {
  const ok = { streams: [{ codec_type: "audio" }, { codec_type: "video", width: 1920, height: 1080 }], format: { duration: "12.5" } };
  assert.deepEqual(parseProbe(JSON.stringify(ok)), { duration: 12.5, width: 1920, height: 1080 });
  for (const bad of [{}, { streams: [], format: { duration: "1" } }, { ...ok, format: {} }, { ...ok, format: { duration: "N/A" } }]) {
    assert.throws(() => parseProbe(JSON.stringify(bad)));
  }
});

class FakeTimers implements Timers {
  time = 0;
  private tasks: { id: number; at: number; run: () => void }[] = [];
  private next = 1;

  now = () => this.time;

  set = (run: () => void, ms: number) => {
    this.tasks.push({ id: this.next, at: this.time + ms, run });
    return this.next++;
  };

  clear = (handle: unknown) => {
    this.tasks = this.tasks.filter((t) => t.id !== handle);
  };

  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.tasks.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.clear(due.id);
      this.time = due.at;
      due.run();
    }
    this.time = end;
  }
}

test("the debouncer collects bursts but cannot be postponed for ever", () => {
  const timers = new FakeTimers();
  const runs: number[] = [];
  const debounce = new Debouncer(() => runs.push(timers.time), 400, 2000, timers);
  debounce.poke();
  timers.advance(300);
  debounce.poke();
  timers.advance(399);
  assert.deepEqual(runs, []);
  timers.advance(1);
  assert.deepEqual(runs, [700]);
  for (let i = 0; i < 30; i++) {
    debounce.poke();
    timers.advance(100);
  }
  assert.deepEqual(runs, [700, 2700]);
  debounce.cancel();
  timers.advance(10000);
  assert.deepEqual(runs, [700, 2700]);
});

test("the watcher survives a folder that is missing, replaced or failing", () => {
  const timers = new FakeTimers();
  let identity: string | null = null;
  let changed: (file: string | null) => void = () => {};
  let failed: () => void = () => {};
  let open = 0;
  let reports = 0;
  const watcher = new FolderWatcher(() => reports++, {
    timers, quietMs: 100, maxMs: 500, checkMs: 1000,
    identity: () => identity,
    watch: (_folder, onChange, onError) => {
      open++;
      changed = onChange;
      failed = onError;
      return { close: () => void open-- };
    },
  });
  watcher.start("C:\\clips");
  assert.equal(watcher.watching, false);
  timers.advance(5000);
  assert.deepEqual([open, reports], [0, 0]);
  identity = "1";
  timers.advance(1200);
  assert.deepEqual([open, reports], [1, 1], "it appeared");
  changed("a.mp4");
  changed(null);
  timers.advance(200);
  assert.equal(reports, 2);
  changed(`.cliptool-${"0".repeat(32)}.partial`);
  timers.advance(200);
  assert.equal(reports, 2, "temporary files are ignored");
  identity = "2";
  timers.advance(1200);
  assert.deepEqual([open, reports], [1, 3], "replaced");
  identity = null;
  failed();
  timers.advance(200);
  assert.deepEqual([open, reports], [0, 4], "removed");
  identity = "3";
  timers.advance(1200);
  assert.deepEqual([open, reports], [1, 5], "back");
  changed("b.mp4");
  watcher.stop();
  timers.advance(10000);
  assert.deepEqual([open, reports], [0, 5]);
});

test("thumbnails are made one at a time and a clip can be taken away", async () => {
  let live = 0;
  let most = 0;
  const started: string[] = [];
  const done: string[] = [];
  const held = new Map<string, () => void>();
  const thumbnailer = new Thumbnailer(
    { get: async () => null, put: async () => {}, prepare: async () => {}, tempFile: (k) => k, discardTemp: async () => {} },
    (source, _picture, signal) => new Promise((resolve, reject) => {
      started.push(source);
      most = Math.max(most, ++live);
      const end = (work: () => void) => {
        live--;
        work();
      };
      if (source === "bad") return end(() => reject(new Error("corrupt")));
      signal.addEventListener("abort", () => end(() => reject(new Error("cancelled"))));
      held.set(source, () => end(() => resolve({ duration: 1, width: 2, height: 2, thumbnail: false })));
    }),
    { busy: () => true, busyGapMs: 5, log: () => {}, done: (job, meta) => done.push(`${job.id}:${meta ? "ok" : "failed"}`) },
  );
  const job = (name: string): Job => ({ id: name, key: name, source: name });
  thumbnailer.want([job("one"), job("two"), job("bad")]);
  await eventually(() => started.length === 1, "the first job");
  await thumbnailer.block("one");
  assert.equal(live, 0, "block waits for the job to end");
  await eventually(() => started.length === 2, "the second job");
  held.get("two")!();
  await eventually(() => done.length === 2, "the rest");
  assert.deepEqual([done, most], [["two:ok", "bad:failed"], 1]);
  assert.ok(thumbnailer.failed("bad"));
  thumbnailer.want([job("one"), job("bad")]);
  await sleep(50);
  assert.equal(started.length, 3, "a blocked clip waits and a failure is not retried at once");
  thumbnailer.want([job("three")]);
  await eventually(() => started.includes("three"), "the third job");
  await thumbnailer.stop();
  assert.deepEqual([live, thumbnailer.active, thumbnailer.waiting], [0, false, 0]);
});

test("the library lists, renames, deletes and notices outside changes", async () => {
  await inTempFolder(async (root) => {
    const folder = path.join(root, "clips");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "old.mp4"), "old");
    utimesSync(path.join(folder, "old.mp4"), new Date(1000000), new Date(1000000));
    writeFileSync(path.join(folder, "new.mp4"), "newer");
    let changes = 0;
    let answer = false;
    let during = () => {};
    const details: ClipItem[] = [];
    const trashed: string[] = [];
    const host: LibraryHost = {
      folder: () => folder, recording: () => false, changed: () => changes++, clip: (c) => details.push(c),
      confirmDelete: async () => (during(), answer),
      trash: async (file) => {
        trashed.push(path.basename(file));
        unlinkSync(file);
      },
      reveal: () => {}, log: () => {},
    };
    const library = new Library(host, {
      cacheDir: path.join(root, "cache"),
      generate: async () => ({ duration: 4, width: 16, height: 9, thumbnail: false }),
      watcher: { quietMs: 30, maxMs: 200, checkMs: 100 },
    });
    try {
      assert.equal((await library.list("")).total, 0, "nothing happens while closed");
      library.open();
      const first = await library.list("");
      assert.deepEqual(first.clips.map((c) => c.name), ["new", "old"]);
      assert.ok(!JSON.stringify(first).includes("clip-library-test"), "no paths");
      const [newest, oldest] = first.clips;

      library.want([newest.id]);
      await eventually(() => details.some((c) => c.id === newest.id && c.duration === 4), "details");

      const renamed = await library.rename(newest.id, "renamed");
      assert.deepEqual([renamed.ok, renamed.clip?.id, renamed.clip?.duration], [true, newest.id, 4]);
      assert.deepEqual(names(folder), ["old.mp4", "renamed.mp4"]);
      assert.match((await library.rename(newest.id, "OLD")).error!, /already exists/);
      assert.match((await library.rename(newest.id, "a?b")).error!, /may not contain/);
      assert.equal((await library.rename("f".repeat(24), "x")).ok, false);
      assert.equal((await library.rename(newest.id, "Renamed")).ok, true);
      assert.deepEqual(names(folder), ["Renamed.mp4", "old.mp4"].sort());

      const seen = changes;
      writeFileSync(path.join(folder, "outside.mp4"), "x");
      await eventually(async () => changes > seen && (await library.list("outside")).clips.length === 1, "the outside file");

      assert.deepEqual(await library.remove(oldest.id), { ok: true, deleted: false });
      answer = true;
      during = () => writeFileSync(path.join(folder, "old.mp4"), "replaced meanwhile");
      assert.equal((await library.remove(oldest.id)).deleted, false);
      assert.deepEqual(trashed, []);
      during = () => {};
      await library.refresh();
      assert.equal((await library.remove(oldest.id)).deleted, true);
      assert.deepEqual(trashed, ["old.mp4"]);
      assert.equal(existsSync(path.join(folder, "old.mp4")), false);
    } finally {
      await library.close();
    }
    assert.deepEqual(library.activity, { watching: false, thumbnails: false, streams: 0 });
  });
});
