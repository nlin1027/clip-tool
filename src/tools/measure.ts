/** Samples GPU use (idle baseline, then while capturing) and FFmpeg CPU time. */
import { execFile } from "node:child_process";
import { unlinkSync } from "node:fs";
import * as os from "node:os";
import { promisify } from "node:util";
import { startCapture } from "../recorder/ffmpeg";
import { parseFlags, prepareSession, requestFromFlags } from "../recorder/session";

const run = promisify(execFile);
const FIELDS = ["utilization.gpu", "utilization.encoder", "clocks.sm", "clocks.mem", "clocks.video"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function gpuSample(): Promise<number[]> {
  const { stdout } = await run("nvidia-smi", [`--query-gpu=${FIELDS.join(",")}`, "--format=csv,noheader,nounits", "--id=0"]);
  return stdout.trim().split(",").map(Number);
}

async function cpuSeconds(pid: number): Promise<number> {
  const { stdout } = await run("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    `(Get-Process -Id ${Math.trunc(pid)}).TotalProcessorTime.TotalMilliseconds`,
  ]);
  return Number(stdout.trim().replace(",", ".")) / 1000;
}

async function sampleFor(seconds: number): Promise<number[][]> {
  const samples: number[][] = [];
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    samples.push(await gpuSample());
    await sleep(1000);
  }
  return samples;
}

function report(label: string, samples: number[][]) {
  console.log(`${label} (${samples.length} samples)`);
  FIELDS.forEach((field, i) => {
    const v = samples.map((s) => s[i]);
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    console.log(`  ${field}: mean ${mean.toFixed(1)}, min ${Math.min(...v)}, max ${Math.max(...v)}`);
  });
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const seconds = Number(flags.get("seconds") ?? 20);
  if (!(seconds >= 10)) throw new Error("--seconds must be at least 10");
  const s = prepareSession({ ...requestFromFlags(flags), durationSeconds: seconds + 8 });

  console.log("sampling idle baseline...");
  report("idle baseline", await sampleFor(seconds));

  const capture = startCapture(s.ffmpeg, s.args, s.logFile, (seconds + 30) * 1000);
  const done = capture.done.then(() => undefined, (e: Error) => e);
  try {
    await sleep(3000); // skip start-up cost
    const t0 = Date.now();
    const c0 = await cpuSeconds(capture.child.pid!);
    const samples = await sampleFor(seconds);
    const c1 = await cpuSeconds(capture.child.pid!);
    const core = (100 * (c1 - c0)) / ((Date.now() - t0) / 1000);
    report("capturing", samples);
    console.log(`FFmpeg CPU: ${core.toFixed(1)}% of one logical core, ${(core / os.cpus().length).toFixed(2)}% of ${os.cpus().length} logical cores`);
  } finally {
    capture.stop();
    const error = await done;
    if (!flags.has("keep")) {
      try { unlinkSync(s.output); } catch { /* nothing was written */ }
    }
    if (error) throw error;
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
