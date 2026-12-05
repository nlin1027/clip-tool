/** Which files are clips, and which new names the user may give them. Pure. */
import * as path from "node:path";
import { fileNameProblem } from "../saver/filename";

/** The longest full path other Windows programs can be relied on to open (MAX_PATH less the NUL). */
export const MAX_PATH_LENGTH = 259;

/** Names of the app's own temporary files. */
const OWN_PREFIX = ".cliptool-";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** A plain file name (no folder part, no stream) that the library shows. */
export function isClipName(name: string): boolean {
  return name.length > 4 && /\.mp4$/i.test(name) && !/[\\/:\u0000]/.test(name) &&
    !name.toLowerCase().startsWith(OWN_PREFIX);
}

/** The name without its extension, as shown and edited. */
export const clipTitle = (name: string): string => name.slice(0, -4);

/**
 * The file name for a title typed by the user. `.mp4` is always added; a typed one is not doubled.
 * Throws with the reason if Windows (or this app) cannot use it in `folder`.
 */
export function nameFromTitle(folder: string, title: string): string {
  const name = `${/\.mp4$/i.test(title) ? title.slice(0, -4) : title}.mp4`;
  const problem = fileNameProblem(name);
  if (problem) throw new Error(problem);
  if (LONE_SURROGATE.test(name)) throw new Error("the name contains an invalid character");
  if (!isClipName(name)) throw new Error(`names starting with "${OWN_PREFIX}" are used by Clip Tool itself`);
  const length = path.join(path.resolve(folder), name).length;
  if (length > MAX_PATH_LENGTH) {
    throw new Error(`the name is too long for this folder: the full path would be ${length} characters, Windows allows ${MAX_PATH_LENGTH}`);
  }
  return name;
}
