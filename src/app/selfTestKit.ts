/** Small helpers shared by the parts of the app self-test, and the names its launcher uses. */
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import * as path from "node:path";
import { ROOT } from "../recorder/ffmpeg";

/** The clips `npm run verify-app` puts into its temporary clips folder before starting the app. */
export const TEST_CLIPS = {
  big: "Big 1080p60",
  small: "Small one",
  other: "Small two",
  corrupt: "Corrupt",
  half: "Half copied",
  fillers: 150,
  filler: (n: number) => `Filler ${String(n).padStart(3, "0")}`,
  bigSeconds: 12,
} as const;

export interface ProcessRow {
  pid: number;
  name: string;
  type: string;
  workingSetMb: number;
  privateWsMb: number;
  commitMb: number;
  cpuPercentOfOneCore: number | null;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function until(what: string, ms: number, test: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

export function listProcesses(rootPid: number, seconds: number): Promise<ProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT, "scripts", "app-processes.ps1"),
      "-RootPid", String(rootPid), "-SampleSeconds", String(seconds), "-Json",
    ], { encoding: "utf8", timeout: 90000, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (e) {
        reject(e);
      }
    });
  });
}

export function processTable(rows: ProcessRow[]): string {
  const lines = rows.map((r) => `  ${String(r.pid).padStart(6)} ${r.name.padEnd(18)} ${r.type.padEnd(36)} ` +
    `private WS ${r.privateWsMb} MB, working set ${r.workingSetMb} MB, commit ${r.commitMb} MB, CPU ${r.cpuPercentOfOneCore}% of a core`);
  const total = (key: "privateWsMb" | "workingSetMb") => rows.reduce((s, r) => s + r[key], 0).toFixed(1);
  const cpu = rows.reduce((s, r) => s + (r.cpuPercentOfOneCore ?? 0), 0).toFixed(2);
  return `${lines.join("\n")}\n  total: ${rows.length} processes, private WS ${total("privateWsMb")} MB, ` +
    `working set ${total("workingSetMb")} MB, CPU ${cpu}% of a core`;
}

export function reporter(dir: string) {
  const file = path.join(dir, "report.txt");
  return (line: string) => appendFileSync(file, `${line}\n`);
}
