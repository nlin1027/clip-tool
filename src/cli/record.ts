/** `npm run record`: rolling buffer of the primary monitor; hotkey or typed "save" writes a clip. */
import { mkdirSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { listCaptureDevices, locateNative } from "../audio/helper";
import { audioEnabled } from "../audio/protocol";
import { cleanStaleSessions, createSessionDir, defaultBufferRoot, removeSessionDir } from "../buffer/sessionDir";
import { SegmentStore } from "../buffer/store";
import { BoundedLog } from "../log";
import { DesktopEvent } from "../platform/hotkey";
import { videosFolder } from "../platform/knownFolders";
import { acquireLock, lockName } from "../platform/singleInstance";
import { WinHelper } from "../platform/winHelper";
import { AUDIO_KBPS } from "../recorder/args";
import { captureFactory, clock } from "../recorder/captureRun";
import { chooseEncoder, detectEncoders } from "../recorder/encoders";
import { locateTool, ROOT, runTool } from "../recorder/ffmpeg";
import { parseFlags } from "../recorder/session";
import { DEFAULT_COORDINATOR, SaveCoordinator } from "../saver/coordinator";
import { saveClip } from "../saver/save";
import { Supervisor } from "../supervisor/supervisor";
import { estimatedMegabytes, parseRecordOptions } from "./options";

/** Extra footage kept beyond the clip length. */
const SPARE_SECONDS = 5;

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
  const root = defaultBufferRoot();
  const unlock = await acquireLock(lockName(root));
  if (!unlock) throw new Error("another recorder is already running");

  const log = new BoundedLog(path.join(ROOT, "logs", "recorder.log"));
  const say = (message: string) => {
    console.log(message);
    log.write(message);
  };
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

  const folder = path.resolve(options.folder ?? path.join(await videosFolder(), "Clips"));
  mkdirSync(folder, { recursive: true });

  cleanStaleSessions(root, (m) => say(`WARNING: ${m}`));
  const sessionDir = createSessionDir(root);
  const store = new SegmentStore(options.clipSeconds + SPARE_SECONDS, (file) => {
    try {
      unlinkSync(path.join(sessionDir, file));
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  });

  const helper = new WinHelper(options.hotkey, (m) => say(m));
  const supervisor = new Supervisor(
    captureFactory(
      {
        ffmpeg, sessionDir, encoder, byHandle,
        resolution: options.resolution, fps: options.fps, bitrateKbps: options.bitrateKbps, audio: sound,
      },
      store,
      (m) => log.write(m),
      say,
    ),
    {
      log: say,
      nudge: () => helper.nudge(),
      gaveUp: (reason) => {
        say(`ERROR: recording stopped after repeated failures: ${reason}\n` +
          `Details: ${log.file}. Type "restart" to try again; what is buffered can still be saved.`);
        if (options.sound) helper.notify("failed");
      },
    },
  );
  const coordinator = new SaveCoordinator(
    store,
    (segments, date) => saveClip({ ffmpeg, sessionDir, segments, folder, date }),
    { ...DEFAULT_COORDINATOR, clipSeconds: options.clipSeconds },
  );

  let quitting = false;
  const save = (source: string) => {
    if (quitting) return;
    const pressAt = clock();
    const date = new Date();
    say(`save requested (${source})`);
    coordinator.save(pressAt, date, supervisor.currentRunId).then(
      (r) => {
        say(`saved: ${r.path} (${r.seconds.toFixed(1)} s)`);
        if (!r.complete) say("WARNING: capture was not delivering at the press; the clip ends at the last finished footage");
        if (options.sound) helper.notify("saved");
      },
      (e: Error) => {
        say(`ERROR: save failed: ${e.message}`);
        if (options.sound) helper.notify("failed");
      },
    );
  };

  // Reasons for which capture is deliberately off.
  const paused = new Set<string>();
  let restartTimer: NodeJS.Timeout | undefined;
  /** Debounced, because Windows reports display and power changes in bursts. */
  const scheduleRestart = (reason: string) => {
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      if (!quitting && !paused.size) void supervisor.restart(reason);
    }, 2000);
  };
  const pause = (reason: string) => {
    if (quitting || paused.has(reason)) return;
    paused.add(reason);
    clearTimeout(restartTimer);
    if (paused.size === 1) void supervisor.stop(reason);
  };
  const resume = (reason: string, event: string) => {
    paused.delete(reason);
    scheduleRestart(event);
  };

  const onDesktop = (event: DesktopEvent) => {
    log.write(`desktop event: ${event}`);
    switch (event) {
      case "hotkey": return save("hotkey");
      case "display-change": return scheduleRestart("display change");
      case "sleep":
        store.newEpoch();
        return pause("sleep");
      case "wake": return resume("sleep", "wake from sleep");
      case "lock": return pause("lock");
      case "unlock": return resume("lock", "session unlocked");
      case "display-off": return pause("display-off");
      case "display-on": return resume("display-off", "display on");
    }
  };

  const { hotkeyProblem } = await helper.start(onDesktop);
  if (hotkeyProblem) say(`WARNING: HOTKEY UNAVAILABLE: ${hotkeyProblem}. Typing "save" still works.`);

  // Fallback for a sleep that was not announced: the wall clock jumps.
  let lastBeat = Date.now();
  const heartbeat = setInterval(() => {
    const now = Date.now();
    if (now - lastBeat > 20000) {
      store.newEpoch();
      resume("sleep", "system clock jumped (sleep?)");
    }
    lastBeat = now;
  }, 1000);

  await supervisor.restart("start");
  say(`buffer: last ${options.clipSeconds} s at ${options.fps} fps, ${options.bitrateKbps} kbit/s ` +
    `(a full clip is about ${estimatedMegabytes(options.bitrateKbps + (sound ? AUDIO_KBPS : 0), options.clipSeconds).toFixed(0)} MB)`);
  say(`audio: system ${options.audio.systemAudio ? "on" : "off"}, microphone ${options.audio.mic ?? "off"}` +
    `${options.audio.offsetMs ? `, offset ${options.audio.offsetMs} ms` : ""}`);
  say(`temp buffer: ${sessionDir}`);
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
    clearInterval(heartbeat);
    clearTimeout(restartTimer);
    clearTimeout(statsTimer);
    // Keep recording until every pending save has its last segment.
    await coordinator.selectionsDone();
    await supervisor.stop("quit");
    await coordinator.drain();
    if (!removeSessionDir(sessionDir)) say(`WARNING: could not completely remove ${sessionDir}`);
    await helper.stop();
    unlock();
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
      case "restart":
        paused.clear();
        return void supervisor.restart("requested");
      case "status":
        say(`state: ${supervisor.state}${paused.size ? ` (paused: ${[...paused].join(", ")})` : ""}, ` +
          `buffered ${store.bufferedSeconds().toFixed(0)} s in ${store.list().length} segments`);
        return reportHelper();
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
