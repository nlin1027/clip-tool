import { execFile } from "node:child_process";
import * as path from "node:path";

/** The real Videos known folder (it may be redirected), via the Windows shell API. */
export function videosFolder(): Promise<string> {
  const script = "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('MyVideos')))";
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 30000, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      const folder = Buffer.from(stdout.trim(), "base64").toString("utf8");
      if (!path.isAbsolute(folder)) return reject(new Error("Windows reported no Videos folder; pass --folder="));
      resolve(folder);
    });
  });
}
