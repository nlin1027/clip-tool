/** The rolling buffer: which segments exist, which may be deleted, and each run's clock offset. */
import { duration, Segment } from "./select";
import { SegmentEntry } from "./segmentList";

export interface RunState {
  runId: number;
  format: string;
  /** Smallest observed (arrival time - segment end); null until the first segment. */
  offset: number | null;
  lastEnd: number;
  ended: boolean;
}

/** Called with the new segment, or with null when a run has ended. */
export type StoreListener = (added: Segment | null) => void;

export class SegmentStore {
  private segments: Segment[] = [];
  private pins = new Map<string, number>();
  private runs = new Map<number, RunState>();
  private listeners = new Set<StoreListener>();
  /** Files whose deletion failed and is retried later. */
  private undeleted: string[] = [];
  private epoch = 0;

  constructor(
    private readonly keepSeconds: number,
    /** Deletes a segment file; returns false if it should be retried. */
    private readonly remove: (file: string) => boolean,
  ) {}

  startRun(runId: number, format: string): void {
    this.runs.set(runId, { runId, format, offset: null, lastEnd: 0, ended: false });
  }

  run(runId: number): RunState | undefined {
    return this.runs.get(runId);
  }

  add(runId: number, entry: SegmentEntry, arrivedAt: number): Segment {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`segment for unknown run ${runId}`);
    const offset = Math.min(run.offset ?? Infinity, arrivedAt - entry.end);
    run.offset = offset;
    run.lastEnd = entry.end;
    const segment: Segment = { ...entry, runId, epoch: this.epoch, format: run.format, endAt: offset + entry.end };
    this.segments.push(segment);
    // Listeners run before eviction so that a waiting save can pin what just arrived.
    this.emit(segment);
    this.evict();
    return segment;
  }

  /** Learns the run's timing from a finished segment but does not keep it. */
  skip(runId: number, entry: SegmentEntry, arrivedAt: number): void {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`segment for unknown run ${runId}`);
    run.offset = Math.min(run.offset ?? Infinity, arrivedAt - entry.end);
    run.lastEnd = entry.end;
    if (!this.remove(entry.file)) this.undeleted.push(entry.file);
  }

  endRun(runId: number): void {
    const run = this.runs.get(runId);
    if (!run || run.ended) return;
    run.ended = true;
    // Forget old runs that no longer own any segment.
    for (const [id, state] of this.runs) {
      if (id < runId && state.ended && !this.segments.some((s) => s.runId === id)) this.runs.delete(id);
    }
    this.emit(null);
  }

  /** Called around system sleep: older footage can no longer be joined to newer footage. */
  newEpoch(): void {
    this.epoch++;
  }

  list(): readonly Segment[] {
    return this.segments;
  }

  bufferedSeconds(): number {
    return this.segments.reduce((sum, s) => sum + duration(s), 0);
  }

  /** Protects segments from deletion until the returned function is called. */
  pin(segments: readonly Segment[]): () => void {
    const files = segments.map((s) => s.file);
    for (const f of files) this.pins.set(f, (this.pins.get(f) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const f of files) {
        const n = (this.pins.get(f) ?? 0) - 1;
        if (n > 0) this.pins.set(f, n);
        else this.pins.delete(f);
      }
      this.evict();
    };
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Deletes segments that fall outside the newest `keepSeconds` and are not pinned. */
  evict(): void {
    this.undeleted = this.undeleted.filter((f) => !this.remove(f));
    let newer = 0;
    const kept: Segment[] = [];
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const s = this.segments[i];
      const expired = newer >= this.keepSeconds - 0.05;
      newer += duration(s);
      if (!expired || this.pins.has(s.file)) kept.push(s);
      else if (!this.remove(s.file)) this.undeleted.push(s.file);
    }
    this.segments = kept.reverse();
  }

  private emit(added: Segment | null): void {
    for (const listener of [...this.listeners]) listener(added);
  }
}
