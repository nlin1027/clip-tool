/** Size-bounded log: the current file plus one older one. */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import * as path from "node:path";

export class BoundedLog {
  private size = 0;

  constructor(readonly file: string, private readonly maxBytes = 2 * 1024 * 1024) {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.size = statSync(file).size;
    } catch { /* new file */ }
  }

  write(message: string): void {
    const text = `${new Date().toISOString()} ${message.slice(0, 4000)}\n`;
    const bytes = Buffer.byteLength(text);
    try {
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        renameSync(this.file, `${this.file}.1`);
        this.size = 0;
      }
      appendFileSync(this.file, text);
      this.size += bytes;
    } catch { /* logging must never stop the recorder */ }
  }
}
