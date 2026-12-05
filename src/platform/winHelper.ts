/** Client for scripts/win-helper.ps1: JSON lines on its stdout, one-word commands on its stdin. */
import { ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { ROOT } from "../recorder/ffmpeg";
import { Desktop, DesktopEvent, Hotkey } from "./hotkey";

const EVENTS: ReadonlySet<string> = new Set<DesktopEvent>([
  "hotkey", "display-change", "sleep", "wake", "lock", "unlock", "display-off", "display-on",
]);

export type HelperMessage =
  | { type: "ready"; hotkeyError: number }
  | { type: "event"; event: DesktopEvent }
  | { type: "stats"; workingSetMb: number; privateMb: number; cpuMs: number };

export function parseHelperLine(line: string): HelperMessage | null {
  let data: any;
  try {
    data = JSON.parse(line);
  } catch {
    return null;
  }
  if (data?.event === "ready" && Number.isInteger(data.hotkeyError)) return { type: "ready", hotkeyError: data.hotkeyError };
  if (data?.event === "stats") {
    return { type: "stats", workingSetMb: Number(data.workingSetMb), privateMb: Number(data.privateMb), cpuMs: Number(data.cpuMs) };
  }
  return EVENTS.has(data?.event) ? { type: "event", event: data.event as DesktopEvent } : null;
}

export function hotkeyProblem(label: string, error: number): string | null {
  if (error === 0) return null;
  if (error === 1409) {
    return `${label} is already registered by another program (the NVIDIA overlay uses Alt+F10 by default). ` +
      `Change it there, or start with --hotkey=Ctrl+Alt+F10`;
  }
  return `could not register ${label} (Windows error ${error})`;
}

export class WinHelper implements Desktop {
  private child: ChildProcess | null = null;
  private stopping = false;
  private restarts = 0;
  private statsWaiters: ((text: string | null) => void)[] = [];

  constructor(private readonly hotkey: Hotkey, private readonly log: (message: string) => void) {}

  start(onEvent: (event: DesktopEvent) => void): Promise<{ hotkeyProblem: string | null }> {
    return new Promise((resolve) => {
      const script = path.join(ROOT, "scripts", "win-helper.ps1");
      const child = spawn("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
        "-ParentPid", String(process.pid),
        "-Modifiers", String(this.hotkey.modifiers),
        "-VirtualKey", String(this.hotkey.vk),
      ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      this.child = child;
      const timer = setTimeout(() => {
        resolve({ hotkeyProblem: "the helper did not become ready; the hotkey is unavailable" });
        child.kill();
      }, 30000);
      child.stdin!.on("error", () => {});
      child.stderr!.on("data", (d) => this.log(`helper: ${String(d).trim()}`));
      createInterface({ input: child.stdout! }).on("line", (line) => {
        const m = parseHelperLine(line);
        if (!m) return this.log(`helper: unexpected output: ${line.slice(0, 200)}`);
        if (m.type === "event") return onEvent(m.event);
        if (m.type === "stats") {
          const text = `helper memory: ${m.workingSetMb} MB working set, ${m.privateMb} MB private; CPU time so far ${m.cpuMs} ms`;
          this.statsWaiters.splice(0).forEach((w) => w(text));
          return;
        }
        clearTimeout(timer);
        resolve({ hotkeyProblem: hotkeyProblem(this.hotkey.label, m.hotkeyError) });
      });
      child.once("error", (e) => this.log(`helper error: ${e.message}`));
      child.once("close", (code) => {
        clearTimeout(timer);
        this.child = null;
        this.statsWaiters.splice(0).forEach((w) => w(null));
        resolve({ hotkeyProblem: `the helper exited (${code}); the hotkey is unavailable` });
        if (this.stopping) return;
        this.log(`helper exited unexpectedly (${code})`);
        if (this.restarts >= 3) {
          this.log("ERROR: giving up on the helper: no hotkey or system events. Type save or quit.");
          return;
        }
        this.restarts++;
        setTimeout(() => {
          if (this.stopping) return;
          void this.start(onEvent).then((r) => {
            if (r.hotkeyProblem) this.log(`WARNING: ${r.hotkeyProblem}`);
          });
        }, 2000 * this.restarts);
      });
    });
  }

  nudge(): void {
    this.send("nudge");
  }

  notify(kind: "saved" | "failed"): void {
    this.send(kind === "saved" ? "sound-ok" : "sound-fail");
  }

  stats(): Promise<string | null> {
    if (!this.child) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 3000);
      this.statsWaiters.push((text) => {
        clearTimeout(timer);
        resolve(text);
      });
      this.send("stats");
    });
  }

  stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill(), 3000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      this.send("quit");
      child.stdin!.end();
    });
  }

  private send(command: string): void {
    if (this.child?.stdin?.writable) this.child.stdin.write(`${command}\n`);
  }
}
