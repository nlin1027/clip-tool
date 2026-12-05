/** The notification sound: the native helper, run for a moment. It has no window, so focus stays put. */
import { spawn } from "node:child_process";

export function playTone(helper: string, kind: "saved" | "failed", log: (m: string) => void): void {
  const child = spawn(helper, [`--tone=${kind === "saved" ? "ok" : "fail"}`], { stdio: "ignore", windowsHide: true });
  const timer = setTimeout(() => child.kill(), 5000);
  child.once("error", (e) => log(`notification sound: ${e.message}`));
  child.once("close", (code) => {
    clearTimeout(timer);
    if (code !== 0) log(`notification sound failed (${code}); is the helper up to date? Run "npm run build-helper"`);
  });
}
