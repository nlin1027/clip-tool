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
  /** `\\.\DISPLAYn`. */
  device?: string;
  /** Device interface path of the attached monitor. */
  id?: string;
}

/** The enumeration script sends device strings as base64, to avoid any quoting. */
const decode = (value: unknown): string | undefined =>
  typeof value === "string" && value ? Buffer.from(value, "base64").toString("utf8") : undefined;

export function parseMonitorJson(text: string): Monitor[] {
  const data: unknown = JSON.parse(text.trim());
  const list = Array.isArray(data) ? data : [data];
  return list.map((m: any) => {
    const numbers = [m?.index, m?.x, m?.y, m?.width, m?.height];
    if (!numbers.every(Number.isInteger) || !/^\d+$/.test(String(m?.hmonitor)) || typeof m?.primary !== "boolean") {
      throw new Error(`unexpected monitor record: ${JSON.stringify(m)}`);
    }
    const device = decode(m.device);
    const id = decode(m.id);
    return {
      index: m.index, hmonitor: String(m.hmonitor), x: m.x, y: m.y,
      width: m.width, height: m.height, primary: m.primary,
      ...(device ? { device } : {}), ...(id ? { id } : {}),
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
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct INFO {
    public int Size; public RECT Monitor, Work; public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct DEVICE {
    public int Size;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public int StateFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Id;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Key;
  }
  delegate bool Proc(IntPtr h, IntPtr dc, IntPtr rc, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, Proc p, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr h, ref INFO i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, uint n, ref DEVICE d, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  static string Encode(string s) { return Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(s ?? "")); }
  public static string Json() {
    // Per-monitor awareness, so that differently scaled monitors report real pixels.
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
    catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
    var list = new List<string>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (h, dc, rc, d) => {
      var i = new INFO(); i.Size = Marshal.SizeOf(typeof(INFO)); GetMonitorInfo(h, ref i);
      var m = new DEVICE(); m.Size = Marshal.SizeOf(typeof(DEVICE));
      string id = EnumDisplayDevices(i.Device, 0, ref m, 1) ? m.Id : "";
      list.Add(string.Format("{{\\"index\\":{0},\\"hmonitor\\":\\"{1}\\",\\"x\\":{2},\\"y\\":{3},\\"width\\":{4},\\"height\\":{5},\\"primary\\":{6},\\"device\\":\\"{7}\\",\\"id\\":\\"{8}\\"}}",
        list.Count, h.ToInt64(), i.Monitor.L, i.Monitor.T, i.Monitor.R - i.Monitor.L, i.Monitor.B - i.Monitor.T,
        (i.Flags & 1) != 0 ? "true" : "false", Encode(i.Device), Encode(id)));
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
