/**
 * Thumbnails and durations, kept in the app's data folder as `<key>.json` and `<key>.jpg`. The key
 * follows the content (see `cacheKey`). The cache is bounded; the least recently used entries go.
 * Only files with names this class creates are ever deleted.
 */
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import * as path from "node:path";

export interface ClipMeta {
  duration: number;
  width: number;
  height: number;
  /** Whether there is a picture. */
  thumbnail: boolean;
}

export const CACHE_FILE = /^([0-9a-f]{40})\.(json|jpg|tmp)$/;

export interface CacheLimits {
  maxEntries: number;
  maxBytes: number;
}

export const CACHE_LIMITS: CacheLimits = { maxEntries: 3000, maxBytes: 150 * 1024 * 1024 };

export interface CacheEntry {
  key: string;
  bytes: number;
  usedMs: number;
}

/** The keys to delete, oldest use first, until both limits hold. */
export function selectEvictions(entries: readonly CacheEntry[], limits: CacheLimits, keep: ReadonlySet<string> = new Set()): string[] {
  let count = entries.length;
  let bytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  const out: string[] = [];
  const candidates = entries.filter((e) => !keep.has(e.key)).sort((a, b) => a.usedMs - b.usedMs);
  for (const e of candidates) {
    if (count <= limits.maxEntries && bytes <= limits.maxBytes) break;
    out.push(e.key);
    count--;
    bytes -= e.bytes;
  }
  return out;
}

export function parseMeta(json: string): ClipMeta | null {
  try {
    const m = JSON.parse(json);
    const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (!number(m?.duration) || !number(m.width) || !number(m.height) || typeof m.thumbnail !== "boolean") return null;
    return { duration: m.duration, width: m.width, height: m.height, thumbnail: m.thumbnail };
  } catch {
    return null;
  }
}

export class ThumbnailCache {
  private readonly memory = new Map<string, ClipMeta>();
  /** Keys with a .json file; filled on first use so that misses cost nothing. */
  private known: Promise<Set<string>> | null = null;

  constructor(readonly dir: string, private readonly limits: CacheLimits = CACHE_LIMITS) {}

  thumbFile(key: string): string {
    return path.join(this.dir, `${key}.jpg`);
  }

  tempFile(key: string): string {
    return path.join(this.dir, `${key}.tmp`);
  }

  /** What is already in memory. */
  peek(key: string): ClipMeta | null {
    return this.memory.get(key) ?? null;
  }

  async get(key: string): Promise<ClipMeta | null> {
    const held = this.memory.get(key);
    if (held) return held;
    const known = await this.keys();
    if (!known.has(key)) return null;
    const file = path.join(this.dir, `${key}.json`);
    try {
      const meta = parseMeta(await readFile(file, "utf8"));
      if (meta && (!meta.thumbnail || (await stat(this.thumbFile(key))).isFile())) {
        this.memory.set(key, meta);
        const now = new Date();
        await utimes(file, now, now).catch(() => {});
        return meta;
      }
    } catch { /* unreadable: make it again */ }
    known.delete(key);
    return null;
  }

  async prepare(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** If `meta.thumbnail`, the picture must be in `tempFile(key)`. */
  async put(key: string, meta: ClipMeta): Promise<void> {
    const known = await this.keys();
    if (meta.thumbnail) await rename(this.tempFile(key), this.thumbFile(key));
    await writeFile(path.join(this.dir, `${key}.json`), JSON.stringify(meta));
    known.add(key);
    this.memory.set(key, meta);
  }

  async discardTemp(key: string): Promise<void> {
    await unlink(this.tempFile(key)).catch(() => {});
  }

  /** Brings the cache within its limits and removes leftovers. Keys in `keep` are in use. */
  async prune(keep: ReadonlySet<string> = new Set()): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    const entries = new Map<string, CacheEntry & { files: string[]; complete: boolean }>();
    for (const name of names) {
      const match = CACHE_FILE.exec(name);
      if (!match) continue;
      try {
        const info = await stat(path.join(this.dir, name));
        const entry = entries.get(match[1]) ?? { key: match[1], bytes: 0, usedMs: 0, files: [], complete: false };
        entry.bytes += info.size;
        entry.usedMs = Math.max(entry.usedMs, info.mtimeMs);
        entry.files.push(name);
        if (match[2] === "json") entry.complete = true;
        entries.set(entry.key, entry);
      } catch { /* gone meanwhile */ }
    }
    // A job that was cut off leaves a picture without a description: recent ones may still be in progress.
    const stale = [...entries.values()].filter((e) => !e.complete && Date.now() - e.usedMs > 600000);
    const evict = new Set([
      ...stale.map((e) => e.key),
      ...selectEvictions([...entries.values()].filter((e) => e.complete), this.limits, keep),
    ]);
    const known = await this.keys();
    for (const key of evict) {
      for (const name of entries.get(key)!.files) await unlink(path.join(this.dir, name)).catch(() => {});
      known.delete(key);
      this.memory.delete(key);
    }
    return evict.size;
  }

  private keys(): Promise<Set<string>> {
    this.known ??= readdir(this.dir).then(
      (names) => new Set(names.filter((n) => n.endsWith(".json") && CACHE_FILE.test(n)).map((n) => n.slice(0, 40))),
      () => new Set<string>(),
    );
    return this.known;
  }
}
