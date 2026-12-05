/** Drives the real command-line recorder from a check, saving into a temp folder it then removes. */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { ROOT } from "../recorder/ffmpeg";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function startRecorder(extra: string[], hotkey: string) {
  const folder = mkdtempSync(path.join(os.tmpdir(), "clip-tool-verify-"));
  const child = spawn(process.execPath, [
    path.join(ROOT, "dist", "src", "cli", "record.js"),
    `--folder=${folder}`, "--length=15", "--no-sound", `--hotkey=${hotkey}`, ...extra,
  ], { stdio: ["pipe", "pipe", "inherit"] });
  const lines: string[] = [];
  createInterface({ input: child.stdout! }).on("line", (line) => {
    console.log(`  | ${line}`);
    lines.push(line);
  });
  let code: number | null | undefined;
  const exited = new Promise<void>((r) => child.once("close", (c) => {
    code = c;
    r();
  }));
  child.stdin!.on("error", () => {});

  async function waitFor(pattern: RegExp, from: number, ms: number): Promise<RegExpExecArray> {
    const until = Date.now() + ms;
    for (;;) {
      for (const line of lines.slice(from)) {
        const m = pattern.exec(line);
        if (m) return m;
      }
      if (code !== undefined) throw new Error(`the recorder exited (${code})`);
      if (Date.now() > until) throw new Error(`the recorder did not print ${pattern}`);
      await sleep(100);
    }
  }

  const close = async (): Promise<number | null | undefined> => {
    if (code === undefined) {
      child.stdin!.write("quit\n");
      await Promise.race([exited, sleep(30000)]);
    }
    const result = code;
    child.kill();
    await sleep(1000);
    // Only files inside the folder created above.
    for (const name of readdirSync(folder)) unlinkSync(path.join(folder, name));
    rmdirSync(folder);
    return result;
  };

  try {
    await waitFor(/^log: /, 0, 90000);
  } catch (e) {
    await close();
    throw e;
  }
  return {
    lines,
    close,
    /** Saves a clip and returns its path. */
    async save(): Promise<string> {
      const from = lines.length;
      child.stdin!.write("save\n");
      const m = await waitFor(/^saved: (.*\.mp4) \(|^ERROR: save failed.*/, from, 60000);
      if (!m[1]) throw new Error(m[0]);
      return m[1];
    },
  };
}
