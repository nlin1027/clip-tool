/**
 * The clips folder is the source of truth. A clip is a regular `.mp4` file directly inside it:
 * links of any kind are not followed.
 */
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import * as path from "node:path";
import { isClipName } from "./names";

export interface ClipFile {
  name: string;
  size: number;
  modifiedMs: number;
  /** Identifies this content for the thumbnail cache; see `cacheKey`. */
  key: string;
}

export interface Identity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

/**
 * The same for a renamed file (NTFS keeps the file index), different once the content changes. File
 * systems without a file index (ino 0) fall back to the path, so a rename there only costs a new
 * thumbnail.
 */
export function cacheKey(identity: Identity, file: string): string {
  const who = identity.ino ? `${identity.dev}:${identity.ino}` : `path:${file.toLowerCase()}`;
  return createHash("sha1").update(`v1|${who}|${identity.size}|${identity.mtimeNs}`).digest("hex");
}

/** The full path of `name` in `folder`; throws for anything that is not a clip directly inside it. */
export function clipPath(folder: string, name: string): string {
  const base = path.resolve(folder);
  const file = path.join(base, name);
  if (!isClipName(name) || path.basename(file) !== name || path.dirname(file) !== base) {
    throw new Error("that is not a clip in the clips folder");
  }
  return file;
}

function describe(name: string, file: string, info: BigIntStats): ClipFile {
  return { name, size: Number(info.size), modifiedMs: Number(info.mtimeNs / 1000000n), key: cacheKey(info, file) };
}

/** Looks at the file now. Throws if it is gone, or is not a regular file. */
export async function statClip(folder: string, name: string): Promise<ClipFile & { path: string }> {
  const file = clipPath(folder, name);
  let info: BigIntStats;
  try {
    info = await lstat(file, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("the file no longer exists");
    throw e;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("that is not an ordinary file");
  return { ...describe(name, file, info), path: file };
}

export interface Scan {
  files: ClipFile[];
  /** Why the folder could not be read. */
  problem: string | null;
}

const BATCH = 32;

export async function scanFolder(folder: string): Promise<Scan> {
  let names: string[];
  try {
    names = (await readdir(folder)).filter(isClipName);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const problem = code === "ENOENT" ? `The clips folder ${folder} does not exist. It is created when the next clip is saved.`
      : code === "ENOTDIR" ? `${folder} is not a folder.`
        : `The clips folder cannot be read: ${(e as Error).message}`;
    return { files: [], problem };
  }
  const files: ClipFile[] = [];
  for (let i = 0; i < names.length; i += BATCH) {
    const found = await Promise.all(names.slice(i, i + BATCH).map(async (name) => {
      try {
        const { path: _, ...file } = await statClip(folder, name);
        return file;
      } catch {
        return null; // gone meanwhile, a folder or a link
      }
    }));
    for (const file of found) if (file) files.push(file);
  }
  return { files, problem: null };
}
