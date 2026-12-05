/**
 * Per-session temp folder. Cleanup deletes only folders carrying this app's marker, only files with
 * names this app generates, and never recurses.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SEGMENT_FILE } from "./segmentList";

export const SESSION_DIR = /^session-[0-9a-f]{32}$/;
export const MARKER = "clip-tool-session.json";
export const CONCAT_FILE = /^concat-[0-9a-f]{32}\.txt$/;
/** Temporary joined stream a save writes when a clip spans a restart. */
export const JOIN_FILE = /^join-[0-9a-f]{32}-\d+\.ts$/;
export const JOURNAL_FILE = /^partial-[0-9a-f]{32}\.json$/;
/** Temporary file a save writes into the clips folder. */
export const PARTIAL_CLIP = /^\.cliptool-[0-9a-f]{32}\.partial$/;

export const defaultBufferRoot = (): string => path.join(os.tmpdir(), "clip-tool-buffer");
export const randomId = (): string => randomBytes(16).toString("hex");

export interface Marker {
  app: "clip-tool";
  id: string;
  pid: number;
}

export function createSessionDir(root: string): string {
  mkdirSync(root, { recursive: true });
  const id = `session-${randomId()}`;
  const dir = path.join(root, id);
  mkdirSync(dir);
  const marker: Marker = { app: "clip-tool", id, pid: process.pid };
  writeFileSync(path.join(dir, MARKER), JSON.stringify(marker), { flag: "wx" });
  return dir;
}

function readMarker(dir: string): Marker | null {
  try {
    const m = JSON.parse(readFileSync(path.join(dir, MARKER), "utf8"));
    return m?.app === "clip-tool" && m.id === path.basename(dir) ? m : null;
  } catch {
    return null;
  }
}

function tryUnlink(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** Removes a half-written clip recorded in a session journal, if the path still looks like one. */
function removeJournaledPartial(journal: string): boolean {
  let target: unknown;
  try {
    target = JSON.parse(readFileSync(journal, "utf8")).partial;
  } catch {
    return true; // unreadable journal: nothing can be proven, so only the journal goes
  }
  if (typeof target !== "string" || !path.isAbsolute(target) || !PARTIAL_CLIP.test(path.basename(target))) return true;
  return tryUnlink(target);
}

/** Deletes one session folder. Returns false if anything had to be left behind. */
export function removeSessionDir(dir: string): boolean {
  if (!SESSION_DIR.test(path.basename(dir))) return false;
  try {
    // A junction or symlink with our name is not our folder.
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const names = readdirSync(dir);
    if (names.length === 0) {
      rmdirSync(dir);
      return true;
    }
    if (!readMarker(dir)) return false;
    let clean = true;
    for (const name of names) {
      if (name === MARKER) continue;
      const file = path.join(dir, name);
      if (SEGMENT_FILE.test(name) || CONCAT_FILE.test(name) || JOIN_FILE.test(name)) clean = tryUnlink(file) && clean;
      else if (JOURNAL_FILE.test(name)) clean = removeJournaledPartial(file) && tryUnlink(file) && clean;
      else clean = false;
    }
    if (!clean) return false; // keep the marker so a later start can try again
    unlinkSync(path.join(dir, MARKER));
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function recentlyWritten(dir: string, withinMs: number, now: number): boolean {
  try {
    return readdirSync(dir).some((n) => SEGMENT_FILE.test(n) && now - statSync(path.join(dir, n)).mtimeMs < withinMs);
  } catch {
    return false;
  }
}

/**
 * Removes leftovers of earlier sessions. Call only while holding the single-instance lock.
 * A folder whose segments are still being written is left alone and reported.
 */
export function cleanStaleSessions(root: string, warn: (message: string) => void, now = Date.now()): number {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!SESSION_DIR.test(name)) continue;
    const dir = path.join(root, name);
    if (recentlyWritten(dir, 3000, now)) {
      warn(`${dir} was written to seconds ago; an orphaned ffmpeg.exe may be running. Not deleting it this time.`);
    } else if (removeSessionDir(dir)) {
      removed++;
    } else {
      warn(`could not completely remove leftover folder ${dir}`);
    }
  }
  return removed;
}
