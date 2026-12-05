/**
 * The clip library, without Electron. It works only while open (that is, while the window exists):
 * it watches the folder, lists it, makes thumbnails for what is visible, serves media, renames and
 * deletes. The window refers to clips by random ids handed out here.
 */
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import type { ClipItem, DeleteReply, LibraryView, RenameReply, Result } from "../ipc/contract";
import { ThumbnailCache } from "./cache";
import { ClipFile, clipPath, scanFolder, statClip } from "./files";
import type { Generator } from "./generate";
import { MediaServer, MediaTarget, SCHEME } from "./media";
import { clipTitle, nameFromTitle } from "./names";
import { selectClips } from "./query";
import { fileError, renameClipFile, RenameOps, renameOps } from "./rename";
import { Job, Thumbnailer, ThumbnailerOptions } from "./thumbnailer";
import { FolderWatcher, WatcherOptions } from "./watcher";

export interface LibraryHost {
  /** The clips folder as currently set. */
  folder(): string;
  recording(): boolean;
  /** The list differs from before. */
  changed(): void;
  /** One clip's thumbnail or duration arrived. */
  clip(item: ClipItem): void;
  confirmDelete(title: string): Promise<boolean>;
  /** Moves a file to the Recycle Bin; throws if that fails. */
  trash(file: string): Promise<void>;
  reveal(file: string): void;
  log(message: string): void;
}

export interface LibraryOptions {
  cacheDir: string;
  generate: Generator;
  watcher?: WatcherOptions;
  thumbnails?: Pick<ThumbnailerOptions, "busyGapMs" | "idleGapMs" | "retryMs">;
  renameOps?: RenameOps;
}

type Entry = ClipFile & { id: string };

const BATCH = 32;
const failure = (e: unknown) => ({ ok: false as const, error: (e as Error).message });

export class Library {
  readonly media: MediaServer;
  readonly cache: ThumbnailCache;
  private readonly thumbnailer: Thumbnailer;
  private readonly watcher: FolderWatcher;
  private entries = new Map<string, Entry>();
  private opened = false;
  private current = "";
  private problem: string | null = null;
  private scanned = false;
  private pruned = false;
  private queued: Promise<void> | null = null;
  /** Scans, renames and deletes happen one at a time, so that a scan never sees half of one. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: LibraryHost, private readonly options: LibraryOptions) {
    this.cache = new ThumbnailCache(options.cacheDir);
    this.media = new MediaServer((kind, id) => this.target(kind, id));
    this.thumbnailer = new Thumbnailer(
      this.cache,
      async (source, picture, signal) => {
        await statClip(path.dirname(source), path.basename(source));
        return options.generate(source, picture, signal);
      },
      {
        ...options.thumbnails,
        busy: () => host.recording(),
        done: (job) => this.thumbnailDone(job),
        log: (m) => host.log(m),
      },
    );
    this.watcher = new FolderWatcher(() => void this.refresh(), options.watcher);
  }

  get isOpen(): boolean {
    return this.opened;
  }

  /** Whether anything is still being done on the library's behalf. */
  get activity(): { watching: boolean; thumbnails: boolean; streams: number } {
    return { watching: this.watcher.watching, thumbnails: this.thumbnailer.active, streams: this.media.openStreams };
  }

  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.show(this.host.folder());
  }

  /** Stops watching, thumbnail work and streams. */
  async close(): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    this.watcher.stop();
    this.entries = new Map();
    await Promise.all([this.thumbnailer.stop(), this.media.releaseAll()]);
  }

  /** Follows a change of the clips folder setting. */
  sync(): void {
    if (!this.opened || this.host.folder() === this.current) return;
    void this.thumbnailer.stop();
    void this.media.releaseAll();
    this.show(this.host.folder());
    this.host.changed();
  }

  /** Looks at the folder again. Never rejects. */
  refresh(): Promise<void> {
    if (!this.opened) return Promise.resolve();
    this.queued ??= this.serial(async () => {
      this.queued = null;
      await this.scan();
    }).catch((e: Error) => {
      this.queued = null;
      this.host.log(`ERROR: library: ${e.stack ?? e.message}`);
    });
    return this.queued;
  }

  async list(query: string): Promise<LibraryView> {
    this.sync();
    if (this.opened && !this.scanned) await this.refresh();
    const selected = selectClips([...this.entries.values()].map((e) => ({ ...e, modified: e.modifiedMs })), query);
    for (let i = 0; i < selected.length; i += BATCH) {
      await Promise.all(selected.slice(i, i + BATCH).map((e) => this.cache.get(e.key)));
    }
    return { clips: selected.map((e) => this.item(e)), total: this.entries.size, problem: this.problem };
  }

  /** The clips now visible and still without details, most wanted first. */
  want(ids: readonly string[]): Result {
    if (!this.opened) return { ok: true };
    const jobs: Job[] = [];
    for (const id of ids) {
      const e = this.entries.get(id);
      if (e) jobs.push({ id, key: e.key, source: clipPath(this.current, e.name) });
    }
    this.thumbnailer.want(jobs);
    return { ok: true };
  }

  rename(id: string, title: string): Promise<RenameReply> {
    return this.serial(async (): Promise<RenameReply> => {
      const entry = this.entry(id);
      const folder = this.current;
      const name = nameFromTitle(folder, title);
      if (name !== entry.name) {
        await this.release(id);
        try {
          await statClip(folder, entry.name);
          await renameClipFile(folder, entry.name, name, this.options.renameOps ?? renameOps);
          this.host.log(`renamed: ${entry.name} -> ${name}`);
          const { path: _, ...file } = await statClip(folder, name);
          if (this.entries.has(id)) this.entries.set(id, { ...file, id });
        } finally {
          this.unblock(id);
        }
        this.host.changed();
        void this.refresh();
      }
      const after = this.entry(id);
      await this.cache.get(after.key);
      return { ok: true, clip: this.item(after) };
    }).catch((e: Error) => {
      this.host.log(`rename failed: ${e.message}`);
      void this.refresh();
      return failure(e);
    });
  }

  /** Asks the user first; the file goes to the Recycle Bin. */
  async remove(id: string): Promise<DeleteReply> {
    try {
      const asked = this.entry(id);
      if (!(await this.host.confirmDelete(clipTitle(asked.name)))) return { ok: true, deleted: false };
      return await this.serial(async (): Promise<DeleteReply> => {
        const entry = this.entry(id);
        if (entry.name !== asked.name || entry.key !== asked.key) {
          throw new Error("the file changed while you were deciding. Nothing was deleted.");
        }
        await this.release(id);
        try {
          const target = await statClip(this.current, entry.name);
          if (target.key !== entry.key) throw new Error("the file has just changed. Nothing was deleted.");
          try {
            await this.host.trash(target.path);
          } catch (e) {
            throw new Error(`Windows could not move the file to the Recycle Bin (is it in use?): ${fileError(e).message}`);
          }
          this.entries.delete(id);
          this.host.log(`moved to the Recycle Bin: ${entry.name}`);
        } finally {
          this.unblock(id);
        }
        this.host.changed();
        void this.refresh();
        return { ok: true, deleted: true };
      });
    } catch (e) {
      this.host.log(`delete failed: ${(e as Error).message}`);
      void this.refresh();
      return { ...failure(e), deleted: false };
    }
  }

  async reveal(id: string): Promise<Result> {
    try {
      const target = await statClip(this.current, this.entry(id).name);
      this.host.reveal(target.path);
      return { ok: true };
    } catch (e) {
      void this.refresh();
      return failure(e);
    }
  }

  private show(folder: string): void {
    this.current = folder;
    this.entries = new Map();
    this.problem = null;
    this.scanned = false;
    this.watcher.start(folder);
    void this.refresh();
  }

  private async scan(): Promise<void> {
    if (!this.opened) return;
    const folder = this.current;
    const result = await scanFolder(folder);
    if (!this.opened || folder !== this.current) return;

    // Files keep their id as long as they keep their name.
    const ids = new Map([...this.entries.values()].map((e) => [e.name.toLowerCase(), e.id]));
    const next = new Map<string, Entry>();
    let changed = result.problem !== this.problem || result.files.length !== this.entries.size;
    for (const file of result.files) {
      const lower = file.name.toLowerCase();
      const id = ids.get(lower) ?? randomBytes(12).toString("hex");
      ids.delete(lower);
      const old = this.entries.get(id);
      if (!old || old.name !== file.name || old.key !== file.key) changed = true;
      next.set(id, { ...file, id });
    }
    this.entries = next;
    this.problem = result.problem;
    this.scanned = true;
    if (changed) this.host.changed();
    if (!this.pruned) {
      this.pruned = true;
      const keep = new Set(result.files.map((f) => f.key));
      void this.cache.prune(keep).catch((e: Error) => this.host.log(`thumbnail cache: ${e.message}`));
    }
  }

  private entry(id: string): Entry {
    const e = this.opened ? this.entries.get(id) : undefined;
    if (!e) throw new Error("that clip is no longer in the folder");
    return e;
  }

  private item(e: Entry): ClipItem {
    const meta = this.cache.peek(e.key);
    return {
      id: e.id,
      name: clipTitle(e.name),
      modified: e.modifiedMs,
      size: e.size,
      duration: meta?.duration ?? null,
      width: meta?.width ?? 0,
      height: meta?.height ?? 0,
      state: meta ? "ready" : this.thumbnailer.failed(e.key) ? "unreadable" : "pending",
      thumbnail: meta?.thumbnail ? `${SCHEME}://thumb/${e.id}?v=${e.key}` : null,
      video: `${SCHEME}://clip/${e.id}?v=${e.key}`,
    };
  }

  private thumbnailDone(job: Job): void {
    const e = this.entries.get(job.id);
    if (this.opened && e && e.key === job.key) this.host.clip(this.item(e));
  }

  private async target(kind: "clip" | "thumb", id: string): Promise<MediaTarget | null> {
    const e = this.opened ? this.entries.get(id) : undefined;
    if (!e) return null;
    if (kind === "clip") {
      const file = await statClip(this.current, e.name);
      return { file: file.path, size: file.size };
    }
    const meta = await this.cache.get(e.key);
    return meta?.thumbnail ? { file: this.cache.thumbFile(e.key), size: 0 } : null;
  }

  /** Lets go of everything this process holds on the clip. */
  private async release(id: string): Promise<void> {
    await Promise.all([this.media.block(id), this.thumbnailer.block(id)]);
  }

  private unblock(id: string): void {
    this.media.unblock(id);
    this.thumbnailer.unblock(id);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
}
