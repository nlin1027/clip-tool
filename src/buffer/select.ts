/** Pure selection of the segments that make up a clip. */

export interface Segment {
  file: string;
  runId: number;
  /** Footage from different epochs (separated by system sleep) is never joined. */
  epoch: number;
  /** Segments can only be stream-copied together if the encoded format matches. */
  format: string;
  /** Media time within the run, seconds. */
  start: number;
  end: number;
  /** Estimated monotonic-clock time of the segment's end, seconds. */
  endAt: number;
}

/** Segments with this suffix in their format carry an audio track. */
export const AUDIO_FORMAT = "+aac";

export const duration = (s: Segment): number => s.end - s.start;

/**
 * The media time that a segment must reach to be sure it contains a key press.
 * `offset` is the smallest observed (arrival time - segment end), so it includes pipeline latency
 * and `pressAt - offset` is slightly early; `margin` covers that.
 */
export function pressTarget(pressAt: number, offset: number, margin: number): number {
  return pressAt - offset + margin;
}

/** Index of the first segment of `runId` that reaches `target`, or -1 if it is not finished yet. */
export function findEndIndex(segments: readonly Segment[], runId: number, target: number): number {
  return segments.findIndex((s) => s.runId === runId && s.end >= target - 1e-6);
}

/** Index of the newest segment written by `runId` or an earlier run, or -1. */
export function lastIndexUpToRun(segments: readonly Segment[], runId: number): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].runId <= runId) return i;
  }
  return -1;
}

/**
 * Walks back from `endIndex` until `seconds` of footage are collected, so the result is between
 * `seconds` and `seconds` plus one segment long. Stops early at a sleep, a format change or a
 * recording gap longer than `maxGap`; shorter restart gaps are simply cut out.
 */
export function selectEndingAt(segments: readonly Segment[], endIndex: number, seconds: number, maxGap: number): Segment[] {
  if (endIndex < 0 || endIndex >= segments.length) return [];
  const chosen = [segments[endIndex]];
  let total = duration(segments[endIndex]);
  for (let i = endIndex - 1; i >= 0 && total < seconds - 0.05; i--) {
    const previous = segments[i];
    const next = chosen[0];
    if (previous.epoch !== next.epoch || previous.format !== next.format) break;
    if (previous.runId !== next.runId && next.endAt - duration(next) - previous.endAt > maxGap) break;
    chosen.unshift(previous);
    total += duration(previous);
  }
  return chosen;
}
