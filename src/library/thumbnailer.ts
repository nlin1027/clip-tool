/**
 * Makes thumbnails for the clips the window currently shows, one at a time. While recording it rests
 * between jobs. A clip being renamed or deleted can be taken away from it.
 */
import type { ClipMeta, ThumbnailCache } from "./cache";
import type { Generator } from "./generate";

export interface Job {
  id: string;
  key: string;
  source: string;
}

export interface ThumbnailerOptions {
  /** True while the recorder is running. */
  busy(): boolean;
  done(job: Job, meta: ClipMeta | null): void;
  log(message: string): void;
  busyGapMs?: number;
  idleGapMs?: number;
  /** A file that could not be read is tried again after this long (it may still have been copying). */
  retryMs?: number;
  now?(): number;
}

interface Running {
  job: Job;
  abort: AbortController;
  finished: Promise<void>;
}

export class Thumbnailer {
  private pending: Job[] = [];
  private running: Running | null = null;
  private rest: NodeJS.Timeout | undefined;
  private readonly blocked = new Set<string>();
  private readonly failures = new Map<string, number>();

  constructor(
    private readonly cache: Pick<ThumbnailCache, "get" | "put" | "prepare" | "tempFile" | "discardTemp">,
    private readonly generate: Generator,
    private readonly options: ThumbnailerOptions,
  ) {}

  /** Replaces what is waiting: clips that scrolled out of view are forgotten. */
  want(jobs: Job[]): void {
    const running = this.running && !this.running.abort.signal.aborted ? this.running.job.key : null;
    this.pending = jobs.filter((j) => j.key !== running);
    this.pump();
  }

  failed(key: string): boolean {
    return this.failures.has(key);
  }

  get active(): boolean {
    return this.running !== null;
  }

  get waiting(): number {
    return this.pending.length;
  }

  /** Resolves once nothing reads this clip; it is not touched again until `unblock`. */
  async block(id: string): Promise<void> {
    this.blocked.add(id);
    this.pending = this.pending.filter((j) => j.id !== id);
    const running = this.running;
    if (running?.job.id !== id) return;
    running.abort.abort();
    await running.finished;
  }

  unblock(id: string): void {
    this.blocked.delete(id);
  }

  async stop(): Promise<void> {
    this.pending = [];
    clearTimeout(this.rest);
    this.rest = undefined;
    const running = this.running;
    if (!running) return;
    running.abort.abort();
    await running.finished;
  }

  private pump(): void {
    if (this.running || this.rest) return;
    const index = this.pending.findIndex((j) => !this.blocked.has(j.id));
    if (index < 0) return;
    const [job] = this.pending.splice(index, 1);
    const abort = new AbortController();
    const running: Running = { job, abort, finished: Promise.resolve() };
    this.running = running;
    running.finished = this.work(job, abort.signal)
      .catch((e: Error) => {
        this.options.log(`thumbnail: ${e.message}`);
        return false;
      })
      .then((heavy) => {
        this.running = null;
        if (abort.signal.aborted && !this.pending.length) return;
        const gap = !heavy ? 0 : this.options.busy() ? this.options.busyGapMs ?? 2000 : this.options.idleGapMs ?? 20;
        if (!gap) return this.pump();
        this.rest = setTimeout(() => {
          this.rest = undefined;
          this.pump();
        }, gap);
      });
  }

  /** Returns whether FFmpeg was run. */
  private async work(job: Job, signal: AbortSignal): Promise<boolean> {
    const now = this.options.now ?? Date.now;
    const cached = await this.cache.get(job.key);
    if (cached) {
      if (!signal.aborted) this.options.done(job, cached);
      return false;
    }
    const failedAt = this.failures.get(job.key);
    if (failedAt !== undefined && now() - failedAt < (this.options.retryMs ?? 30000)) return false;
    if (signal.aborted) return false;
    try {
      await this.cache.prepare();
      const meta = await this.generate(job.source, this.cache.tempFile(job.key), signal);
      if (signal.aborted) return true;
      await this.cache.put(job.key, meta);
      this.failures.delete(job.key);
      this.options.done(job, meta);
    } catch (e) {
      if (!signal.aborted) {
        this.failures.set(job.key, now());
        this.options.log(`thumbnail: ${job.source} could not be read: ${(e as Error).message.slice(0, 300)}`);
        this.options.done(job, null);
      }
    } finally {
      await this.cache.discardTemp(job.key);
    }
    return true;
  }
}
