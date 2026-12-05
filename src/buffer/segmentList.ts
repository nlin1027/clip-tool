/** Parser for FFmpeg's `-segment_list pipe:1 -segment_list_type csv` output. */
import * as path from "node:path";

export interface SegmentEntry {
  file: string;
  /** Media time in seconds, on the timeline of the FFmpeg run that wrote it. */
  start: number;
  end: number;
}

export const SEGMENT_FILE = /^r(\d+)-seg-(\d{8})\.ts$/;

export function segmentPattern(runId: number): string {
  return `r${runId}-seg-%08d.ts`;
}

export function parseSegmentLine(line: string): SegmentEntry | null {
  const parts = line.trim().split(",");
  if (parts.length !== 3) return null;
  const file = path.win32.basename(parts[0].replace(/^"|"$/g, ""));
  if (!SEGMENT_FILE.test(file) || !parts[1].trim() || !parts[2].trim()) return null;
  const start = Number(parts[1]);
  const end = Number(parts[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { file, start, end };
}

/** Reassembles lines from arbitrary pipe chunks. A line without a newline is never reported. */
export class SegmentListParser {
  private pending = "";

  constructor(private readonly onBadLine: (line: string) => void = () => {}) {}

  feed(chunk: string): SegmentEntry[] {
    const lines = (this.pending + chunk).split("\n");
    this.pending = lines.pop() ?? "";
    if (this.pending.length > 4096) {
      this.onBadLine(this.pending.slice(0, 200));
      this.pending = "";
    }
    const entries: SegmentEntry[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = parseSegmentLine(line);
      if (entry) entries.push(entry);
      else this.onBadLine(line.trim().slice(0, 200));
    }
    return entries;
  }
}
