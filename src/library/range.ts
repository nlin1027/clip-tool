/** The HTTP Range header, as far as a media element uses it. Pure. */

export type RangeResult =
  /** Send the whole file. */
  | { status: 200 }
  /** `end` is inclusive. */
  | { status: 206; start: number; end: number }
  | { status: 416 };

/**
 * A header that cannot be understood (other units, several ranges, end before start) is ignored, as
 * RFC 9110 asks; a well-formed one outside the file is refused.
 */
export function parseRange(header: string | null, size: number): RangeResult {
  const match = header === null ? null : /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return { status: 200 };
  if (!match[1]) {
    // The last N bytes.
    const length = Number(match[2]);
    if (length === 0 || size === 0) return { status: 416 };
    return { status: 206, start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const last = match[2] ? Number(match[2]) : Infinity;
  if (last < start) return { status: 200 };
  if (start >= size) return { status: 416 };
  return { status: 206, start, end: Math.min(last, size - 1) };
}
