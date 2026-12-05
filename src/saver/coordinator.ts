/** Turns a key press into a saved clip: waits for the right segment, pins, then joins one at a time. */
import { duration, findEndIndex, lastIndexUpToRun, pressTarget, Segment, selectEndingAt } from "../buffer/select";
import { SegmentStore } from "../buffer/store";

export interface CoordinatorOptions {
  clipSeconds: number;
  /** Added to the estimated press position; see pressTarget. */
  marginSeconds: number;
  /** Restart gaps up to this long are bridged. */
  maxGapSeconds: number;
  /** Longest wait for the segment containing the press. */
  waitMs: number;
  maxQueued: number;
}

export const DEFAULT_COORDINATOR: Omit<CoordinatorOptions, "clipSeconds"> = {
  marginSeconds: 0.5, maxGapSeconds: 30, waitMs: 8000, maxQueued: 20,
};

export interface SaveResult {
  path: string;
  seconds: number;
  /** False if the segment holding the moment of the press never got finished. */
  complete: boolean;
}

export type Writer = (segments: readonly Segment[], date: Date) => Promise<string>;

interface Selection {
  segments: Segment[];
  complete: boolean;
  release: () => void;
}

export class SaveCoordinator {
  private queue: Promise<void> = Promise.resolve();
  private waiting = new Set<Promise<Selection>>();
  private active = 0;

  constructor(
    private readonly store: SegmentStore,
    private readonly write: Writer,
    private readonly options: CoordinatorOptions,
  ) {}

  /** `runId` is the capture run that was live at the press, or null if none was. */
  save(pressAt: number, date: Date, runId: number | null): Promise<SaveResult> {
    if (this.active >= this.options.maxQueued) return Promise.reject(new Error("too many saves are already queued"));
    this.active++;
    const selection = this.select(pressAt, runId);
    this.waiting.add(selection);
    void selection.then(() => this.waiting.delete(selection));

    // Writes are serialised, in press order, to keep the load on the game low.
    const result = this.queue.then(async (): Promise<SaveResult> => {
      const chosen = await selection;
      try {
        const path = await this.write(chosen.segments, date);
        const seconds = chosen.segments.reduce((sum, s) => sum + duration(s), 0);
        return { path, seconds, complete: chosen.complete };
      } finally {
        chosen.release();
      }
    });
    const settled = () => {
      this.active--;
    };
    this.queue = result.then(settled, settled);
    return result;
  }

  /** Resolves once no save is still waiting for segments, so recording may be stopped. */
  async selectionsDone(): Promise<void> {
    await Promise.all([...this.waiting]);
  }

  async drain(): Promise<void> {
    await this.queue;
  }

  private select(pressAt: number, runId: number | null): Promise<Selection> {
    const { clipSeconds, marginSeconds, maxGapSeconds, waitMs } = this.options;
    // Everything already buffered is a candidate, so nothing may expire while we wait.
    const pins = [this.store.pin(this.store.list())];

    return new Promise<Selection>((resolve) => {
      let finished = false;
      let unsubscribe: () => void = () => {};
      let timer: NodeJS.Timeout | undefined;

      const finish = (endIndex: number, complete: boolean) => {
        finished = true;
        clearTimeout(timer);
        unsubscribe();
        const segments = selectEndingAt(this.store.list(), endIndex, clipSeconds, maxGapSeconds);
        const release = this.store.pin(segments);
        pins.forEach((p) => p());
        resolve({ segments, complete, release });
      };

      const check = (timedOut: boolean) => {
        if (finished) return;
        const list = this.store.list();
        if (runId === null) return finish(list.length - 1, false);
        const run = this.store.run(runId);
        if (run && run.offset !== null) {
          const end = findEndIndex(list, runId, pressTarget(pressAt, run.offset, marginSeconds));
          if (end >= 0) return finish(end, true);
        }
        if (timedOut || !run || run.ended) finish(lastIndexUpToRun(list, runId), false);
      };

      unsubscribe = this.store.subscribe((added) => {
        if (finished) return;
        if (added) pins.push(this.store.pin([added]));
        check(false);
      });
      timer = setTimeout(() => check(true), waitMs);
      check(false);
    });
  }
}
