/** Clip names: generation, Windows validity, and numbered alternatives. Pure. */

export const MAX_NAME_LENGTH = 255;

const pad = (n: number) => String(n).padStart(2, "0");

/** `Clip YYYY-MM-DD HH-mm-ss.mp4` in local time. */
export function clipFileName(date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `Clip ${day} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.mp4`;
}

const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Why `name` cannot be used as a clip file name on Windows, or null if it can. */
export function fileNameProblem(name: string): string | null {
  if (!/\.mp4$/i.test(name)) return "the name must end in .mp4";
  const stem = name.slice(0, -4);
  if (!stem.trim()) return "the name is empty";
  if (FORBIDDEN.test(name)) return 'the name may not contain < > : " / \\ | ? * or control characters';
  if (/[ .]$/.test(stem)) return "the name may not end with a space or a dot";
  if (RESERVED.test(name.split(".")[0].trimEnd())) return "the name is reserved by Windows";
  if (name.length > MAX_NAME_LENGTH) return "the name is too long";
  return null;
}

/** `name.mp4`, `name (2).mp4`, `name (3).mp4`, ... */
export function withSuffix(name: string, attempt: number): string {
  if (attempt <= 1) return name;
  return `${name.slice(0, -4)} (${attempt}).mp4`;
}
