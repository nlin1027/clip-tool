import { execFile, execFileSync } from "node:child_process";

export interface Monitor {
  /** Position in EnumDisplayMonitors order. */
  index: number;
  hmonitor: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
}

export function parseMonitorJson(text: string): Monitor[] {
  const data: unknown = JSON.parse(text.trim());
  const list = Array.isArray(data) ? data : [data];
  return list.map((m: any) => {
    const numbers = [m?.index, m?.x, m?.y, m?.width, m?.height];
    if (!numbers.every(Number.isInteger) || !/^\d+$/.test(String(m?.hmonitor)) || typeof m?.primary !== "boolean") {
      throw new Error(`unexpected monitor record: ${JSON.stringify(m)}`);
    }
    return {
      index: m.index, hmonitor: String(m.hmonitor), x: m.x, y: m.y,
      width: m.width, height: m.height, primary: m.primary,
    };
  });
}

/** Returns the primary monitor. Throws rather than guessing when the data is inconsistent. */
export function selectPrimary(monitors: Monitor[]): Monitor {
  const primaries = monitors.filter((m) => m.primary);
  if (primaries.length !== 1) throw new Error(`expected exactly one primary monitor, found ${primaries.length}`);
  const [p] = primaries;
  // Windows always places the primary monitor at the virtual desktop origin.
  if (p.x !== 0 || p.y !== 0) throw new Error(`primary monitor is not at 0,0 (got ${p.x},${p.y})`);
  return p;
}

const ENUM_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Mon {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct INFO { public int Size; public RECT Monitor, Work; public uint Flags; }
  delegate bool Proc(IntPtr h, IntPtr dc, IntPtr rc, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, Proc p, IntPtr data);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr h, ref INFO i);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  public static string Json() {
    SetProcessDPIAware();
    var list = new List<string>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (h, dc, rc, d) => {
      var i = new INFO(); i.Size = Marshal.SizeOf(typeof(INFO)); GetMonitorInfo(h, ref i);
      list.Add(string.Format("{{\\"index\\":{0},\\"hmonitor\\":\\"{1}\\",\\"x\\":{2},\\"y\\":{3},\\"width\\":{4},\\"height\\":{5},\\"primary\\":{6}}}",
        list.Count, h.ToInt64(), i.Monitor.L, i.Monitor.T, i.Monitor.R - i.Monitor.L, i.Monitor.B - i.Monitor.T,
        (i.Flags & 1) != 0 ? "true" : "false"));
      return true;
    }, IntPtr.Zero);
    return "[" + string.Join(",", list) + "]";
  }
}
'@
[Mon]::Json()
`;

const enumArgs = (): string[] => [
  "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ENUM_SCRIPT, "utf16le").toString("base64"),
];

export function enumerateMonitors(): Monitor[] {
  const out = execFileSync("powershell.exe", enumArgs(), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
  });
  return parseMonitorJson(out);
}

/** For use while recording: does not block the event loop that times segments and key presses. */
export function enumerateMonitorsAsync(): Promise<Monitor[]> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", enumArgs(), { encoding: "utf8", timeout: 30000, windowsHide: true }, (error, stdout) => {
      if (error) return reject(error);
      try {
        resolve(parseMonitorJson(stdout));
      } catch (e) {
        reject(e);
      }
    });
  });
}
