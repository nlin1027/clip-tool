/** Joins segments into an MP4 by stream copy, via a temporary file; never overwrites a clip. */
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { AUDIO_FORMAT, duration, Segment } from "../buffer/select";
import { randomId } from "../buffer/sessionDir";
import { clipFileName, fileNameProblem, withSuffix } from "./filename";

/** Names are relative to the list file, which lives in the session folder with the segments. */
export function concatList(segments: readonly Segment[]): string {
  const body = segments.map((s) => `file '${s.file}'\nduration ${duration(s).toFixed(6)}\n`).join("");
  return `ffconcat version 1.0\n${body}`;
}

/*
 * Audio frames do not end on segment boundaries, so segments with audio are not retimed one by one.
 * Segments that follow each other within one run are pieces of one MPEG-TS stream and are read as
 * such, byte after byte (the concat protocol), which keeps every original timestamp.
 */

/** Splits a selection wherever the timestamps stop being continuous. */
export function contiguousGroups(segments: readonly Segment[]): Segment[][] {
  const groups: Segment[][] = [];
  let previous: Segment | undefined;
  for (const s of segments) {
    if (previous && previous.runId === s.runId && Math.abs(s.start - previous.end) < 0.001) groups[groups.length - 1].push(s);
    else groups.push([s]);
    previous = s;
  }
  return groups;
}

export const concatProtocolUrl = (segments: readonly Segment[]): string => `concat:${segments.map((s) => s.file).join("|")}`;

/** For a selection with restarts in it: one file per group, placed by the span of its video. */
export function groupList(files: readonly string[], groups: readonly Segment[][]): string {
  const body = groups.map((g, i) => `file '${files[i]}'\nduration ${(g[g.length - 1].end - g[0].start).toFixed(6)}\n`).join("");
  return `ffconcat version 1.0\n${body}`;
}

async function appendFiles(sources: readonly string[], target: string): Promise<void> {
  for (const source of sources) await pipeline(createReadStream(source), createWriteStream(target, { flags: "a" }));
}

export function saveArgs(input: string, output: string, demuxer: "concat" | null = "concat"): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-n",
    ...(demuxer ? ["-f", demuxer] : []), "-i", input,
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
  const joined: string[] = [];
  try {
    // Written first, so a crash during the save leaves a record that proves the partial is ours.
    writeFileSync(journal, JSON.stringify({ partial }));
    const groups = contiguousGroups(r.segments);
    let args: string[];
    if (!r.segments[0].format.endsWith(AUDIO_FORMAT)) {
      writeFileSync(list, concatList(r.segments));
      args = saveArgs(path.basename(list), partial);
    } else if (groups.length === 1) {
      args = saveArgs(concatProtocolUrl(r.segments), partial, null);
    } else {
      for (let i = 0; i < groups.length; i++) {
        const file = path.join(r.sessionDir, `join-${id}-${i}.ts`);
        joined.push(file);
        await appendFiles(groups[i].map((s) => path.join(r.sessionDir, s.file)), file);
      }
      writeFileSync(list, groupList(joined.map((f) => path.basename(f)), groups));
      args = saveArgs(path.basename(list), partial);
    }
    await runFfmpeg(r.ffmpeg, args, r.sessionDir, 120000);
    if (statSync(partial).size === 0) throw new Error("FFmpeg wrote an empty file");
    return publish(partial, folder, name);
  } finally {
    const partialGone = tryRemove(partial);
    tryRemove(list);
    joined.forEach(tryRemove);
    if (partialGone) tryRemove(journal);
  }
}
