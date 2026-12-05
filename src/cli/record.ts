/** `npm run record`: rolling buffer of the primary monitor; hotkey or typed "save" writes a clip. */
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { listCaptureDevices, locateNative } from "../audio/helper";
import { audioEnabled } from "../audio/protocol";
import { defaultBufferRoot } from "../buffer/sessionDir";
import { BoundedLog } from "../log";
import { videosFolder } from "../platform/knownFolders";
import { WinHelper } from "../platform/winHelper";
import { AUDIO_KBPS } from "../recorder/args";
import { chooseEncoder, detectEncoders } from "../recorder/encoders";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { parseFlags } from "../recorder/session";
import { RecorderService } from "../service/recorderService";
import { estimatedMegabytes, parseRecordOptions } from "./options";

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.has("list-devices")) {
    const devices = listCaptureDevices(locateNative("audio-helper"));
    if (!devices.length) console.log("no active capture devices");
    for (const d of devices) console.log(`${d.isDefault ? "* " : "  "}${d.name}\n    "--mic=${d.id}"`);
    return;
  }
  const options = parseRecordOptions(flags);
  // Checked before anything starts: a missing helper must not turn into silent clips.
  const sound = audioEnabled(options.audio) ? { ...options.audio, helper: locateNative("audio-helper") } : undefined;

  const log = new BoundedLog(path.join(ROOT, "logs", "recorder.log"));
  const say = (message: string) => {
    console.log(message);
    log.write(message);
  };
  let folder = "";
  const helper = new WinHelper(options.hotkey, (m) => say(m));
  const service = await RecorderService.open(defaultBufferRoot(), {
    log: (m) => log.write(m),
    say,
    nudge: () => helper.nudge(),
    folder: () => folder,
    saved: (r) => {
      say(`saved: ${r.path} (${r.seconds.toFixed(1)} s)`);
      if (!r.complete) say("WARNING: capture was not delivering at the press; the clip ends at the last finished footage");
      if (options.sound) helper.notify("saved");
    },
    saveFailed: (e) => {
      say(`ERROR: save failed: ${e.message}`);
      if (options.sound) helper.notify("failed");
    },
    gaveUp: (reason) => {
      say(`ERROR: recording stopped after repeated failures: ${reason}\n` +
        `Details: ${log.file}. Type "restart" to try again; what is buffered can still be saved.`);
      if (options.sound) helper.notify("failed");
    },
  });
  if (!service) throw new Error("another recorder is already running (this program or the Clip Tool app)");
  process.on("uncaughtException", (e) => {
    say(`FATAL: ${e.stack ?? e.message}`);
    process.exit(1); // Windows closes the job object, which ends FFmpeg; the helper sees stdin close.
  });

  const ffmpeg = locateTool("ffmpeg");
  const encoders = detectEncoders(ffmpeg);
  encoders.forEach((r) => log.write(`${r.encoder}: ${r.works ? "OK" : "unavailable"} - ${r.reason}`));
  const encoder = chooseEncoder(encoders);
  const byHandle = /^\s*hmonitor\s/m.test(runTool(ffmpeg, ["-hide_banner", "-h", "filter=gfxcapture"]));
  if (!byHandle) say("WARNING: this FFmpeg cannot select a monitor by handle; using its index");

  folder = path.resolve(options.folder ?? path.join(await videosFolder(), "Clips"));
  mkdirSync(folder, { recursive: true });

  await service.configure({
    clipSeconds: options.clipSeconds,
    config: {
      ffmpeg, encoder, byHandle,
      resolution: options.resolution, fps: options.fps, bitrateKbps: options.bitrateKbps, audio: sound,
    },
  });

  let quitting = false;
  const save = (source: string) => {
    if (!quitting) void service.save(source);
  };

  const { hotkeyProblem } = await helper.start((event) => (event === "hotkey" ? save("hotkey") : service.desktop(event)));
  if (hotkeyProblem) say(`WARNING: HOTKEY UNAVAILABLE: ${hotkeyProblem}. Typing "save" still works.`);

  await service.start("start");
  say(`buffer: last ${options.clipSeconds} s at ${options.fps} fps, ${options.bitrateKbps} kbit/s ` +
    `(a full clip is about ${estimatedMegabytes(options.bitrateKbps + (sound ? AUDIO_KBPS : 0), options.clipSeconds).toFixed(0)} MB)`);
  say(`audio: system ${options.audio.systemAudio ? "on" : "off"}, microphone ${options.audio.mic ?? "off"}` +
    `${options.audio.offsetMs ? `, offset ${options.audio.offsetMs} ms` : ""}`);
  say(`temp buffer: ${service.sessionDir}`);
  say(`clips folder: ${folder}`);
  say(`log: ${log.file}`);
  say(`${hotkeyProblem ? "" : `press ${options.hotkey.label} or `}type: save, status, restart, quit`);

  const reportHelper = () => void helper.stats().then((s) => s && say(s));
  const statsTimer = setTimeout(reportHelper, 10000);

  const input = createInterface({ input: process.stdin });
  const quit = async (why: string) => {
    if (quitting) return;
    quitting = true;
    say(`quitting (${why}); finishing pending saves...`);
    clearTimeout(statsTimer);
    await service.shutdown("quit");
    await helper.stop();
    input.close();
    process.stdin.destroy();
    say("stopped");
  };

  const signal = (name: string) => {
    if (quitting) process.exit(1); // second Ctrl+C: leave at once
    void quit(name);
  };
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(name, () => signal(name));

  input.on("line", (line) => {
    switch (line.trim().toLowerCase()) {
      case "": return;
      case "save": return save("typed");
      case "quit": return void quit("typed");
      case "restart": return void service.start("requested");
      case "status": {
        const s = service.status();
        say(`state: ${s.state}${s.detail ? ` (${s.detail})` : ""}, ` +
          `buffered ${s.bufferedSeconds.toFixed(0)} s in ${s.segments} segments`);
        return reportHelper();
      }
      default: return say("commands: save, status, restart, quit");
    }
  });
  // The parent closed our input: do not linger as an invisible recorder.
  input.on("close", () => void quit("input closed"));
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
