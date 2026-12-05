/**
 * `npm run avsync`: measures the audio-video offset of saved clips. A test program flashes the
 * primary monitor white and beeps at the same instant; the recorder saves a clip, and the two onsets
 * are compared. Clips are deleted after analysis. Keep the PC otherwise quiet, and do not use it
 * while a flash sequence (about 13 s) is on screen.
 *
 *   --points=3 --gap=20            number of measurements and seconds between them
 *   --minutes=120 --interval=300   long-run drift check
 *   --flashes=5                    flashes per measurement
 *   --av-offset-ms=N               passed to the recorder
 */
import { spawn } from "node:child_process";
import { beepOnsets, driftPerHour, flashOnsets, matchOffsets, median } from "../audio/analysis";
import { locateNative } from "../audio/helper";
import { parseFlags } from "../recorder/session";
import { AUDIO_RATE, frameLuma, monoSamples } from "./clipProbe";
import { sleep, startRecorder } from "./testRecorder";

function number(flags: Map<string, string>, name: string, fallback: number, min: number, max: number): number {
  const v = Number(flags.get(name) ?? fallback);
  if (!(v >= min && v <= max)) throw new Error(`--${name} must be from ${min} to ${max}`);
  return v;
}

function runStimulus(exe: string, flashes: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ["--mode=flash", `--count=${flashes}`], { stdio: ["ignore", "ignore", "inherit"] });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(code === 3 ? "stopped with Esc" : `stimulus exited ${code}`))));
  });
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  for (const key of flags.keys()) {
    if (!["points", "gap", "minutes", "interval", "flashes", "av-offset-ms"].includes(key)) throw new Error(`unknown option --${key}`);
  }
  const flashes = number(flags, "flashes", 5, 3, 5);
  const long = flags.has("minutes");
  // Seconds from the start of one measurement to the next.
  const interval = long ? number(flags, "interval", 300, 30, 3600) : number(flags, "gap", 20, 2, 600) + 15;
  const points = long
    ? Math.floor((number(flags, "minutes", 60, 1, 720) * 60) / interval) + 1
    : Math.floor(number(flags, "points", 3, 1, 50));
  const stimulus = locateNative("stimulus");
  const extra = flags.has("av-offset-ms") ? [`--av-offset-ms=${flags.get("av-offset-ms")}`] : [];

  const recorder = await startRecorder(extra, "Ctrl+Alt+Shift+F22");
  const results: { seconds: number; ms: number }[] = [];
  const rows: string[] = [];
  let missed = 0;
  try {
    await sleep(8000);
    const started = Date.now();
    for (let i = 0; i < points; i++) {
      const wait = started + i * interval * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
      const seconds = (Date.now() - started) / 1000;
      await runStimulus(stimulus, flashes);
      const clip = await recorder.save();
      const matched = matchOffsets(flashOnsets(frameLuma(clip)), beepOnsets(monoSamples(clip), AUDIO_RATE));
      let row: string;
      if (matched.length < 3) {
        missed++;
        row = `${seconds.toFixed(0)} s: only ${matched.length} flash/beep pairs found; not counted`;
      } else {
        const values = matched.map((m) => m.ms);
        const ms = median(values);
        results.push({ seconds, ms });
        row = `${seconds.toFixed(0)} s: offset ${ms.toFixed(1)} ms (median of ${values.length}; ` +
          `${Math.min(...values).toFixed(1)} to ${Math.max(...values).toFixed(1)})`;
      }
      rows.push(row);
      console.log(row);
    }
  } finally {
    await recorder.close();
  }

  console.log("\nAudio minus video; positive means the sound is late.");
  rows.forEach((r) => console.log(`  ${r}`));
  const restarts = recorder.lines.filter((l) => l.startsWith("capture failed")).length;
  if (restarts) console.log(`WARNING: capture restarted ${restarts} time(s); each run has its own time origin`);
  if (!results.length) throw new Error("no measurement succeeded");
  const values = results.map((r) => r.ms);
  const overall = median(values);
  console.log(`overall median ${overall.toFixed(1)} ms, spread between points ${(Math.max(...values) - Math.min(...values)).toFixed(1)} ms`);
  const span = results[results.length - 1].seconds - results[0].seconds;
  if (results.length > 1) {
    console.log(`drift ${driftPerHour(results).toFixed(1)} ms/hour over ${(span / 60).toFixed(1)} min` +
      (span < 1800 ? " (too short a span to judge drift)" : ""));
  }
  const current = Number(flags.get("av-offset-ms") ?? 0);
  console.log(`to cancel the median offset: --av-offset-ms=${Math.round(current - overall)}`);
  console.log("Accuracy of the test signal itself is about +-20 ms (screen refresh and audio period).");
  if (missed) process.exitCode = 1;
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
