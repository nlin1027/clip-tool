/**
 * Notices changes in the clips folder. Bursts are collected (but a continuous copy cannot postpone a
 * report for ever), and the folder disappearing, reappearing or being replaced is detected by a
 * periodic look, because Windows keeps watching a directory that has been renamed away.
 */
import { statSync, watch } from "node:fs";
import { PARTIAL_CLIP } from "../buffer/sessionDir";

export interface Timers {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: Timers = {
  now: () => Date.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** Runs `run` once things have been quiet for `quietMs`, and at the latest `maxMs` after the first poke. */
export class Debouncer {
  private handle: unknown = null;
  private first = 0;

  constructor(
    private readonly run: () => void,
    private readonly quietMs: number,
    private readonly maxMs: number,
    private readonly timers: Timers = realTimers,
  ) {}

  poke(): void {
    const now = this.timers.now();
    if (this.handle === null) this.first = now;
    else this.timers.clear(this.handle);
    const delay = Math.max(0, Math.min(this.quietMs, this.first + this.maxMs - now));
    this.handle = this.timers.set(() => {
      this.handle = null;
      this.run();
    }, delay);
  }

  cancel(): void {
    if (this.handle !== null) this.timers.clear(this.handle);
    this.handle = null;
  }
}

export interface WatchHandle {
  close(): void;
}

export interface WatcherOptions {
  quietMs?: number;
  maxMs?: number;
  /** How often to check that the watched folder is still the folder of that name. */
  checkMs?: number;
  timers?: Timers;
  watch?(folder: string, changed: (file: string | null) => void, failed: () => void): WatchHandle;
  /** Which directory has this path, or null if there is none. */
  identity?(folder: string): string | null;
}

function realWatch(folder: string, changed: (file: string | null) => void, failed: () => void): WatchHandle {
  const watcher = watch(folder, { persistent: false }, (_event, file) => changed(file === null ? null : String(file)));
  watcher.on("error", failed);
  return watcher;
}

function directoryIdentity(folder: string): string | null {
  try {
    const info = statSync(folder, { bigint: true });
    return info.isDirectory() ? `${info.dev}:${info.ino}` : null;
  } catch {
    return null;
  }
}

export class FolderWatcher {
  private folder: string | null = null;
  private handle: WatchHandle | null = null;
  private armed: string | null = null;
  private check: unknown = null;
  private readonly debounce: Debouncer;
  private readonly timers: Timers;

  constructor(changed: () => void, private readonly options: WatcherOptions = {}) {
    this.timers = options.timers ?? realTimers;
    this.debounce = new Debouncer(changed, options.quietMs ?? 400, options.maxMs ?? 2000, this.timers);
  }

  get watching(): boolean {
    return this.handle !== null;
  }

  /** Watches `folder`, which need not exist yet. Replaces whatever was watched. */
  start(folder: string): void {
    this.stop();
    this.folder = folder;
    this.arm();
    this.schedule();
  }

  stop(): void {
    this.folder = null;
    this.disarm();
    this.debounce.cancel();
    if (this.check !== null) this.timers.clear(this.check);
    this.check = null;
  }

  private identity(): string | null {
    return (this.options.identity ?? directoryIdentity)(this.folder!);
  }

  private arm(): void {
    const identity = this.identity();
    if (identity === null) return;
    try {
      const handle: WatchHandle = (this.options.watch ?? realWatch)(
        this.folder!,
        (file) => {
          if (this.handle !== handle || (file !== null && PARTIAL_CLIP.test(file))) return;
          this.debounce.poke();
        },
        () => {
          if (this.handle !== handle) return;
          this.disarm();
          this.debounce.poke();
        },
      );
      this.handle = handle;
      this.armed = identity;
    } catch { /* tried again at the next check */ }
  }

  private disarm(): void {
    const handle = this.handle;
    this.handle = null;
    this.armed = null;
    try {
      handle?.close();
    } catch { /* it had already failed */ }
  }

  private schedule(): void {
    this.check = this.timers.set(() => {
      if (this.folder === null) return;
      const identity = this.identity();
      if (identity !== this.armed) {
        const had = this.armed !== null;
        this.disarm();
        if (identity !== null) this.arm();
        if (had || this.armed !== null) this.debounce.poke();
      }
      this.schedule();
    }, this.options.checkMs ?? 3000);
  }
}
