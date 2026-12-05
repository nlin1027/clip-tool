/**
 * Serves clips and thumbnails to the window as `clip-media://clip/<id>` and `clip-media://thumb/<id>`,
 * with Range support for seeking. The window only knows ids; the main process turns them into files.
 *
 * A video's file is opened for one chunk at a time and closed again, so a paused player holds nothing
 * and a rename only has to wait for a read that is already under way.
 */
import { open, readFile } from "node:fs/promises";
import { parseRange } from "./range";

export const SCHEME = "clip-media";
export const CLIP_ID = /^[0-9a-f]{24}$/;
export const CHUNK_BYTES = 512 * 1024;

export type MediaKind = "clip" | "thumb";

export interface MediaTarget {
  file: string;
  size: number;
}

/** Null: no such thing (any more). */
export type MediaResolver = (kind: MediaKind, id: string) => Promise<MediaTarget | null>;

export function parseMediaUrl(url: string): { kind: MediaKind; id: string } | null {
  try {
    const parsed = new URL(url);
    const kind = parsed.hostname;
    const id = parsed.pathname.slice(1);
    if (parsed.protocol !== `${SCHEME}:` || (kind !== "clip" && kind !== "thumb") || !CLIP_ID.test(id)) return null;
    return { kind, id };
  } catch {
    return null;
  }
}

interface Reader {
  abort(): Promise<void>;
}

async function readChunk(file: string, position: number, length: number, size: number): Promise<Uint8Array> {
  const handle = await open(file, "r");
  try {
    if ((await handle.stat()).size !== size) throw new Error("the file changed while it was being read");
    const chunk = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(chunk, done, length - done, position + done);
      if (!bytesRead) throw new Error("the file ended early");
      done += bytesRead;
    }
    return chunk;
  } finally {
    await handle.close();
  }
}

export interface MediaStats {
  requests: number;
  partial: number;
  refused: number;
}

export class MediaServer {
  readonly stats: MediaStats = { requests: 0, partial: 0, refused: 0 };
  private readonly readers = new Map<string, Set<Reader>>();
  private readonly blocked = new Set<string>();

  constructor(private readonly resolve: MediaResolver) {}

  /** Ends every stream of this clip and refuses new ones until `unblock`. */
  async block(id: string): Promise<void> {
    this.blocked.add(id);
    await Promise.all([...(this.readers.get(id) ?? [])].map((r) => r.abort()));
    this.readers.delete(id);
  }

  unblock(id: string): void {
    this.blocked.delete(id);
  }

  async releaseAll(): Promise<void> {
    const all = [...this.readers.values()].flatMap((set) => [...set]);
    this.readers.clear();
    await Promise.all(all.map((r) => r.abort()));
  }

  get openStreams(): number {
    return [...this.readers.values()].reduce((sum, set) => sum + set.size, 0);
  }

  async handle(request: { url: string; method: string; headers: { get(name: string): string | null } }): Promise<Response> {
    this.stats.requests++;
    const refuse = (status: number, headers: Record<string, string> = {}) => {
      this.stats.refused++;
      return new Response(null, { status, headers });
    };
    if (request.method !== "GET" && request.method !== "HEAD") return refuse(405);
    const wanted = parseMediaUrl(request.url);
    if (!wanted) return refuse(404);
    if (wanted.kind === "clip" && this.blocked.has(wanted.id)) return refuse(404);
    try {
      const target = await this.resolve(wanted.kind, wanted.id);
      if (!target) return refuse(404);
      const head = request.method === "HEAD";

      if (wanted.kind === "thumb") {
        const data = await readFile(target.file);
        const body = new Uint8Array(data.length);
        body.set(data);
        return new Response(head ? null : body, {
          status: 200, headers: { "Content-Type": "image/jpeg", "Content-Length": String(body.length), "Cache-Control": "no-store" },
        });
      }

      const range = parseRange(request.headers.get("range"), target.size);
      if (range.status === 416) return refuse(416, { "Content-Range": `bytes */${target.size}` });
      const start = range.status === 206 ? range.start : 0;
      const end = range.status === 206 ? range.end : target.size - 1;
      const headers: Record<string, string> = {
        "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1), "Cache-Control": "no-store",
      };
      if (range.status === 206) {
        headers["Content-Range"] = `bytes ${start}-${end}/${target.size}`;
        this.stats.partial++;
      }
      // A rename may have started while the file was being looked up.
      if (this.blocked.has(wanted.id)) return refuse(404);
      const body = head || end < start ? null : this.stream(wanted.id, target, start, end);
      return new Response(body, { status: range.status, headers });
    } catch {
      return refuse(404);
    }
  }

  private stream(id: string, target: MediaTarget, start: number, end: number): ReadableStream<Uint8Array> {
    let position = start;
    let aborted = false;
    let reading: Promise<void> = Promise.resolve();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const set = this.readers.get(id) ?? new Set<Reader>();
    this.readers.set(id, set);
    const reader: Reader = {
      abort: async () => {
        aborted = true;
        try {
          controller.error(new Error("the file was released"));
        } catch { /* already finished */ }
        await reading;
      },
    };
    set.add(reader);
    const finished = () => {
      set.delete(reader);
      if (!set.size && this.readers.get(id) === set) this.readers.delete(id);
    };
    return new ReadableStream<Uint8Array>({
      start: (c) => {
        controller = c;
      },
      pull: () => {
        if (aborted) return;
        const length = Math.min(CHUNK_BYTES, end - position + 1);
        reading = readChunk(target.file, position, length, target.size).then(
          (chunk) => {
            if (aborted) return;
            controller.enqueue(chunk);
            position += length;
            if (position > end) {
              finished();
              controller.close();
            }
          },
          (e) => {
            finished();
            if (!aborted) controller.error(e);
          },
        );
        return reading;
      },
      cancel: () => {
        aborted = true;
        finished();
      },
    });
  }
}
