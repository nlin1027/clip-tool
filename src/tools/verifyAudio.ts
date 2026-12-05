/**
 * Audio checks for milestone 3. Plays one quiet 440 Hz tone for about 20 s; otherwise keep the PC
 * silent. The microphone is recorded only with --with-mic. Everything recorded is deleted.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { toneProblems } from "../audio/analysis";
import { listCaptureDevices, locateNative } from "../audio/helper";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { AUDIO_RATE, monoSamples, streams } from "./clipProbe";
import { sleep, startRecorder } from "./testRecorder";

export type Check = (ok: boolean, text: string) => void;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lastPid(kind: "audio helper" | "ffmpeg"): number {
  const all = [...readFileSync(path.join(ROOT, "logs", "recorder.log"), "utf8").matchAll(new RegExp(`${kind} pid (\\d+)`, "g"))];
  return Number(all[all.length - 1]?.[1]);
}

/** `unbroken`: saved within one capture run. */
function inspectAudio(check: Check, clip: string, label: string, unbroken: boolean): void {
  const s = streams(clip);
  const a = s.audio;
  check(!!a && a.codec === "aac" && a.rate === 48000 && a.channels === 2, `${label}: has a 48 kHz stereo AAC track`);
  if (!a) return;
  const difference = a.duration - s.videoDuration;
  console.log(`${label}: video ${s.videoDuration.toFixed(3)} s, audio ${a.duration.toFixed(3)} s, ` +
    `largest video frame spacing ${(s.largestFrameGap * 1000).toFixed(1)} ms`);
  check(Math.abs(difference) < (unbroken ? 0.15 : 0.5), `${label}: audio and video lengths agree (${(difference * 1000).toFixed(0)} ms)`);
  if (unbroken) check(s.largestFrameGap < 0.05, `${label}: video frames are continuous with audio on`);
  runTool(locateTool("ffmpeg"), ["-v", "error", "-xerror", "-i", clip, "-f", "null", "-"]);
}

export async function audioCheck(check: Check, withMic: boolean): Promise<void> {
  console.log("\n== Audio (about 90 s; plays a quiet tone once; keep other sound off)");
  const helper = locateNative("audio-helper");
  const stimulus = locateNative("stimulus");

  const self = spawnSync(helper, ["--self-test"], { encoding: "utf8", timeout: 60000 });
  process.stdout.write(self.stdout ?? "");
  check(self.status === 0, "helper self-test (drift correction, silent gap, clipping)");
  const devices = listCaptureDevices(helper);
  console.log(`capture devices: ${devices.length}`);

  if (withMic) console.log("--with-mic: THE DEFAULT MICROPHONE IS RECORDED during this check");
  const recorder = await startRecorder(withMic ? ["--mic=default"] : [], "Ctrl+Alt+Shift+F21");
  let helperPid = NaN;
  let ffmpegPid = NaN;
  let closed = false;
  try {
    await sleep(25000);
    const quiet = await recorder.save();
    inspectAudio(check, quiet, "silence", true);
    const peak = monoSamples(quiet).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    console.log(`silence: peak level ${peak.toFixed(5)} (0 if nothing else made a sound)`);

    const tone = spawn(stimulus, ["--mode=tone", "--seconds=22"], { stdio: "ignore" });
    const toneDone = new Promise<number | null>((r) => tone.once("close", r));
    await sleep(19000);
    const clip = await recorder.save();
    check((await toneDone) === 0, "the test tone played");
    inspectAudio(check, clip, "tone", true);
    const report = toneProblems(monoSamples(clip), AUDIO_RATE, 440);
    console.log(`tone: ${report.seconds.toFixed(2)} s audible; dropouts at [${report.dropouts.slice(0, 10).map((t) => t.toFixed(3))}], ` +
      `jumps at [${report.clicks.slice(0, 10).map((t) => t.toFixed(3))}]`);
    check(report.seconds > 13, "the tone is in the clip");
    check(!withMic && report.dropouts.length === 0 && report.clicks.length === 0 || withMic,
      "no gaps or clicks across segment boundaries (not judged with a microphone)");

    helperPid = lastPid("audio helper");
    check(alive(helperPid), `audio helper pid ${helperPid} is running`);
    process.kill(helperPid);
    await sleep(12000);
    const next = lastPid("audio helper");
    check(next !== helperPid && alive(next), `capture and helper restarted after the helper was killed (pid ${next})`);
    helperPid = next;
    ffmpegPid = lastPid("ffmpeg");
    inspectAudio(check, await recorder.save(), "across the restart", false);

    closed = true;
    check((await recorder.close()) === 0, "recorder exited cleanly");
    check(!alive(helperPid) && !alive(ffmpegPid), "no audio helper or FFmpeg left behind");
  } finally {
    if (!closed) await recorder.close();
  }
}
