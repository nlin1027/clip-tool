import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { buildCaptureArgs, CaptureOptions, Pipeline } from "./args";
import { chooseEncoder, detectEncoders } from "./encoders";
import { locateTool, ROOT, runTool } from "./ffmpeg";
import { enumerateMonitors, selectPrimary } from "./monitors";

export interface SessionRequest {
  pipeline: Pipeline;
  fps: number;
  durationSeconds: number;
  ddagrabOutput?: number;
}

export interface Session {
  ffmpeg: string;
  args: string[];
  output: string;
  logFile: string;
  notes: string[];
}

export function prepareSession(req: SessionRequest): Session {
  const ffmpeg = locateTool("ffmpeg");
  const notes: string[] = [];

  const results = detectEncoders(ffmpeg);
  for (const r of results) notes.push(`${r.encoder}: ${r.works ? "OK" : "unavailable"} - ${r.reason}`);
  const encoder = chooseEncoder(results);

  const monitors = enumerateMonitors();
  const primary = selectPrimary(monitors);
  notes.push(`monitors: ${JSON.stringify(monitors)}`);

  let monitor: CaptureOptions["monitor"];
  if (req.pipeline === "ddagrab") {
    // ddagrab numbers DXGI outputs, which need not match EnumDisplayMonitors order.
    if (req.ddagrabOutput === undefined) {
      throw new Error("ddagrab is experimental: pass --ddagrab-output=N and check the recording shows the primary monitor");
    }
    monitor = { index: req.ddagrabOutput };
    notes.push("WARNING: ddagrab output index was supplied by hand and is not verified to be the primary monitor");
  } else if (/^\s*hmonitor\s/m.test(runTool(ffmpeg, ["-hide_banner", "-h", "filter=gfxcapture"]))) {
    monitor = { hmonitor: primary.hmonitor };
    notes.push(`primary monitor selected by HMONITOR ${primary.hmonitor}`);
  } else {
    monitor = { index: primary.index };
    notes.push(`WARNING: build has no hmonitor option; assuming monitor_idx follows EnumDisplayMonitors order (${primary.index})`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `${req.pipeline}-${req.fps}fps-${stamp}`;
  const output = path.join(ROOT, "recordings", `${base}.mp4`);
  mkdirSync(path.dirname(output), { recursive: true });
  const args = buildCaptureArgs({
    pipeline: req.pipeline, encoder, monitor, width: 1280, height: 720, fps: req.fps,
    bitrateKbps: 5000, keyframeSeconds: 1, durationSeconds: req.durationSeconds, output,
  });
  return { ffmpeg, args, output, logFile: path.join(ROOT, "logs", `${base}.log`), notes };
}

export function parseFlags(argv: string[]): Map<string, string> {
  return new Map(
    argv.map((a) => {
      const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
      if (!m) throw new Error(`unrecognised argument: ${a}`);
      return [m[1], m[2] ?? ""] as [string, string];
    }),
  );
}

export function requestFromFlags(flags: Map<string, string>): SessionRequest {
  const pipeline = flags.get("pipeline") ?? "gfxcapture";
  if (pipeline !== "gfxcapture" && pipeline !== "ddagrab") throw new Error(`unknown pipeline ${pipeline}`);
  const out = flags.get("ddagrab-output");
  return {
    pipeline,
    fps: Number(flags.get("fps") ?? 30),
    durationSeconds: Number(flags.get("seconds") ?? 8),
    ddagrabOutput: out === undefined ? undefined : Number(out),
  };
}
