/** Joins segments into an MP4 by stream copy, via a temporary file; never overwrites a clip. */
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { duration, Segment } from "../buffer/select";
import { randomId } from "../buffer/sessionDir";
import { clipFileName, fileNameProblem, withSuffix } from "./filename";

/** Names are relative to the list file, which lives in the session folder with the segments. */
export function concatList(segments: readonly Segment[]): string {
  const body = segments.map((s) => `file '${s.file}'\nduration ${duration(s).toFixed(6)}\n`).join("");
  return `ffconcat version 1.0\n${body}`;
}

export function saveArgs(list: string, output: string): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-n",
    "-f", "concat", "-i", list,
    "-map", "0", "-c", "copy",
    "-movflags", "+faststart",
    "-f", "mp4", output,
  ];
}

/**
 * Gives `partial` its final name without ever replacing an existing file. A hard link fails if the
 * target exists; a plain rename on Windows would overwrite it.
 */
export function publish(partial: string, folder: string, name: string, link: (from: string, to: string) => void = linkSync): string {
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const target = path.join(folder, withSuffix(name, attempt));
    try {
      link(partial, target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      // No hard links on this file system (FAT, some network shares).
      if (existsSync(target)) continue;
      renameSync(partial, target);
      return target;
    }
    tryRemove(partial);
    return target;
  }
  throw new Error(`no free file name for ${name} in ${folder}`);
}

function tryRemove(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function runFfmpeg(ffmpeg: string, args: string[], cwd: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { cwd, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr!.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg could not join the segments (exit ${code}): ${stderr.trim()}`));
    });
  });
}

export interface SaveRequest {
  ffmpeg: string;
  sessionDir: string;
  segments: readonly Segment[];
  folder: string;
  date: Date;
}

export async function saveClip(r: SaveRequest): Promise<string> {
  if (!r.segments.length) throw new Error("nothing is buffered yet");
  const name = clipFileName(r.date);
  const problem = fileNameProblem(name);
  if (problem) throw new Error(`${name}: ${problem}`);
  const folder = path.resolve(r.folder);
  mkdirSync(folder, { recursive: true });

  const id = randomId();
  const partial = path.join(folder, `.cliptool-${id}.partial`);
  const list = path.join(r.sessionDir, `concat-${id}.txt`);
  const journal = path.join(r.sessionDir, `partial-${id}.json`);
  try {
    // Written first, so a crash during the save leaves a record that proves the partial is ours.
    writeFileSync(journal, JSON.stringify({ partial }));
    writeFileSync(list, concatList(r.segments));
    await runFfmpeg(r.ffmpeg, saveArgs(path.basename(list), partial), r.sessionDir, 120000);
    if (statSync(partial).size === 0) throw new Error("FFmpeg wrote an empty file");
    return publish(partial, folder, name);
  } finally {
    const partialGone = tryRemove(partial);
    tryRemove(list);
    if (partialGone) tryRemove(journal);
  }
}
