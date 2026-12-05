/** settings.json: replaced atomically, and a corrupt file is kept aside rather than lost. */
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { DEFAULT_SETTINGS, Loaded, parseSettings, Settings } from "./schema";

export class SettingsStore {
  constructor(readonly file: string) {}

  load(): Loaded {
    let json: string;
    try {
      json = readFileSync(this.file, "utf8");
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
      return {
        settings: { ...DEFAULT_SETTINGS },
        warnings: missing ? [] : [`could not read the settings (${(e as Error).message}); using the defaults`],
      };
    }
    const loaded = parseSettings(json);
    if (loaded.warnings.length) {
      // The next save overwrites the file; keep what was there.
      try {
        copyFileSync(this.file, `${this.file}.bad`);
        loaded.warnings.push(`the previous file was copied to ${this.file}.bad`);
      } catch { /* the warnings above still stand */ }
    }
    return loaded;
  }

  /** Writes a complete new file and renames it over the old one. Throws if that fails. */
  save(settings: Settings): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    const handle = openSync(temporary, "w");
    try {
      writeFileSync(handle, `${JSON.stringify(settings, null, 2)}\n`);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temporary, this.file);
  }
}
