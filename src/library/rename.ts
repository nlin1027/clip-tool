/**
 * Renames a clip without ever replacing another file.
 *
 * Node's rename replaces an existing target on Windows, and "check, then rename" leaves a gap. So the
 * new name is first claimed by creating an empty file that must not already exist (atomic on every
 * file system), and the clip is then renamed over that placeholder of our own. A hard link followed
 * by a delete would also be atomic, but if another program holds the clip open the delete fails and
 * the file would be left with both names.
 */
import { closeSync, lstatSync, openSync, renameSync, unlinkSync } from "node:fs";
import { clipPath } from "./files";

export interface RenameOps {
  /** Creates an empty file; throws EEXIST (or similar) if anything has that name. */
  claim(file: string): void;
  move(from: string, to: string): void;
  /** Removes our own placeholder: only ever an empty regular file. */
  unclaim(file: string): void;
  /** Which file has this name, or null if none. */
  identity(file: string): string | null;
  wait(ms: number): Promise<void>;
}

export const renameOps: RenameOps = {
  claim: (file) => closeSync(openSync(file, "wx")),
  move: (from, to) => renameSync(from, to),
  unclaim(file) {
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.size === 0) unlinkSync(file);
    } catch { /* already gone */ }
  },
  identity(file) {
    try {
      const info = lstatSync(file, { bigint: true });
      return `${info.dev}:${info.ino}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const BUSY: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);
/** A virus scanner or a process that is just ending may hold a file for a moment. */
const RETRY_MS = [100, 250, 500];

export const LOCKED_MESSAGE =
  "the file is in use by another program, or Windows denied access. Close whatever is using it (a player, an editor, an upload) and try again.";

const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "";

export function fileError(e: unknown): Error {
  if (BUSY.has(code(e))) return new Error(LOCKED_MESSAGE);
  if (code(e) === "ENOENT") return new Error("the file or the folder no longer exists");
  return e as Error;
}

const exists = (name: string) => new Error(`a file named "${name}" already exists. Nothing was overwritten.`);

async function moveWithRetry(from: string, to: string, ops: RenameOps): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return ops.move(from, to);
    } catch (e) {
      if (!BUSY.has(code(e)) || attempt >= RETRY_MS.length) throw e;
      await ops.wait(RETRY_MS[attempt]);
    }
  }
}

/** `from` and `to` are file names in `folder`; the caller has validated `to` with `nameFromTitle`. */
export async function renameClipFile(folder: string, from: string, to: string, ops: RenameOps = renameOps): Promise<void> {
  if (from === to) return;
  const source = clipPath(folder, from);
  const target = clipPath(folder, to);

  if (from.toLowerCase() === to.toLowerCase()) {
    // Only the case changes: to Windows this is the same name. In a case-sensitive folder it may not
    // be, so anything else found under the new name is left alone.
    const there = ops.identity(target);
    if (there !== null && there !== ops.identity(source)) throw exists(to);
    try {
      await moveWithRetry(source, target, ops);
    } catch (e) {
      throw fileError(e);
    }
    return;
  }

  try {
    ops.claim(target);
  } catch (e) {
    if (code(e) === "EEXIST" || ops.identity(target) !== null) throw exists(to);
    throw fileError(e);
  }
  try {
    await moveWithRetry(source, target, ops);
  } catch (e) {
    ops.unclaim(target);
    throw fileError(e);
  }
}
