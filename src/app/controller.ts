/**
 * The app's behaviour without Electron: settings, probing, planning capture, the hotkey, saving and
 * what the window shows. Electron is reached through `Host`.
 */
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { AudioDevice, audioEnabled } from "../audio/protocol";
import type { AppView, Notice, Result, SaveReply, SettingsPatch } from "../ipc/contract";
import { hotkeyFromKeyPress, KeyPress } from "../platform/accelerator";
import { DesktopEvent } from "../platform/hotkey";
import { HotkeyBinding, Registrar } from "../platform/hotkeyBinding";
import { CaptureTarget } from "../recorder/captureRun";
import { EncoderResult, selectEncoder } from "../recorder/encoders";
import { Monitor } from "../recorder/monitors";
import { findMonitor, outputSize } from "../recorder/target";
import { SaveResult } from "../saver/coordinator";
import { CapturePlan, PlanOrProblem, RecorderService, ServiceHooks } from "../service/recorderService";
import { captureKey, clipMegabytes, DEFAULT_SETTINGS, isFolderPath, RESOLUTIONS, Settings } from "../settings/schema";
import { SettingsStore } from "../settings/store";
import { applyPatch, encoderChoices, microphoneChoices, monitorChoices, Probes } from "./devices";
import { ReturnDetector } from "./recovery";

export interface Host {
  log(message: string): void;
  logFile: string;
  defaultClipsFolder: string;
  probes: Probes;
  registrar: Registrar;
  /** Throws if Windows refuses. */
  setStartWithWindows(on: boolean): void;
  playSound(kind: "saved" | "failed"): void;
  notify(title: string, body: string): void;
}

const MAX_NOTICES = 30;
export const RESET_NOTICE = "Recording settings changed: the recorder restarted and the buffer was reset.";

const failure = (e: unknown): Result => ({ ok: false, error: (e as Error).message });

export class Controller {
  settings: Settings = { ...DEFAULT_SETTINGS };
  private service!: RecorderService;
  private readonly hotkey: HotkeyBinding;
  private ready = false;
  private ffmpeg: { ffmpeg: string; byHandle: boolean } | null = null;
  private encoders: EncoderResult[] = [];
  private monitors: Monitor[] = [];
  private microphones: AudioDevice[] = [];
  private toolProblem = "";
  private monitorProblem = "";
  private microphoneProblem = "";
  private planProblem = "";
  private activeEncoder = "";
  private target: CaptureTarget | null = null;
  private announcedFallback = false;
  private notices: Notice[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly savedListeners = new Set<() => void>();
  private readonly returned = new ReturnDetector();
  /** Probing and settings changes happen one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: SettingsStore, private readonly host: Host) {
    this.hotkey = new HotkeyBinding(host.registrar, () => void this.save("hotkey"));
  }

  readonly hooks: ServiceHooks = {
    log: (m) => this.host.log(m),
    say: (m) => {
      this.host.log(m);
      const level = /^(ERROR|WARNING): /.exec(m)?.[1];
      if (level) this.note(level === "ERROR" ? "error" : "warning", m.slice(level.length + 2));
    },
    folder: () => this.clipsFolder,
    saved: (r) => this.onSaved(r),
    saveFailed: (e) => {
      this.host.log(`ERROR: save failed: ${e.message}`);
      this.note("error", `Save failed: ${e.message}`);
      this.alert("failed", "Clip not saved", e.message);
    },
    gaveUp: (reason) => {
      this.host.log(`ERROR: recording stopped after repeated failures: ${reason}`);
      this.note("error", `Recording stopped after repeated failures: ${reason}`);
      this.alert("failed", "Recording stopped", "Capture failed repeatedly. Open Clip Tool for details.");
    },
    changed: () => this.changed(),
  };

  get clipsFolder(): string {
    return this.settings.clipsFolder ?? this.host.defaultClipsFolder;
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  onClipSaved(listener: () => void): void {
    this.savedListeners.add(listener);
  }

  /** True while capture is running or about to. */
  get recording(): boolean {
    const state = this.service?.status().state;
    return state === "recording" || state === "starting" || state === "restarting";
  }

  /** Loads the settings, registers the hotkey, probes the machine and, if wanted, starts recording. */
  init(service: RecorderService): Promise<void> {
    this.service = service;
    const loaded = this.store.load();
    this.settings = loaded.settings;
    loaded.warnings.forEach((w) => this.hooks.say(`WARNING: ${w}`));
    const problem = this.hotkey.set(this.settings.hotkey);
    if (problem) this.hooks.say(`WARNING: hotkey unavailable: ${problem}`);
    this.makeClipsFolder();
    if (this.settings.recordOnLaunch) void service.start("launch");
    return this.serial(async () => {
      await this.probe(true);
      await this.applyPlan();
      this.ready = true;
      this.changed();
    });
  }

  start(): Promise<Result> {
    const started = this.service.start("requested");
    return this.serial(async () => {
      // Whatever prevented recording may have been fixed since: look again.
      if (this.planProblem) {
        await this.probe(true);
        await this.applyPlan();
      }
      await started;
      this.changed();
      return this.planProblem ? { ok: false, error: this.planProblem } : { ok: true };
    });
  }

  async stop(): Promise<Result> {
    await this.service.stop("stopped by the user");
    this.changed();
    return { ok: true };
  }

  toggle(): Promise<Result> {
    const { wanted, state } = this.service.status();
    return wanted && state !== "failed" ? this.stop() : this.start();
  }

  async save(source: string): Promise<SaveReply> {
    const result = await this.service.save(source);
    return result ? { ok: true, path: result.path } : { ok: false, error: "the clip was not saved; see the messages" };
  }

  update(patch: SettingsPatch): Promise<Result> {
    return this.serial(async () => {
      const before = this.settings;
      try {
        const next = applyPatch(before, patch, this.monitors, this.microphones);
        const login = next.startWithWindows !== before.startWithWindows;
        if (login) this.host.setStartWithWindows(next.startWithWindows);
        try {
          this.store.save(next);
        } catch (e) {
          if (login) this.host.setStartWithWindows(before.startWithWindows);
          throw new Error(`the settings could not be saved: ${(e as Error).message}`);
        }
        this.settings = next;
      } catch (e) {
        this.changed();
        return failure(e);
      }
      if (captureKey(before) !== captureKey(this.settings)) {
        this.note("info", RESET_NOTICE);
        this.host.log(RESET_NOTICE);
        await this.applyPlan();
      }
      this.changed();
      return { ok: true };
    });
  }

  /** Only called with a folder the user picked in the main process's dialog. */
  setClipsFolder(folder: string): Promise<Result> {
    return this.serial(async () => {
      try {
        if (!isFolderPath(folder)) throw new Error("that is not a usable folder");
        mkdirSync(folder, { recursive: true });
        const next = { ...this.settings, clipsFolder: path.resolve(folder) };
        this.store.save(next);
        this.settings = next;
        this.host.log(`clips folder: ${next.clipsFolder}`);
      } catch (e) {
        return failure(e);
      }
      this.changed();
      return { ok: true };
    });
  }

  setHotkey(press: KeyPress): Promise<Result> {
    return this.serial(async () => {
      const previous = this.hotkey.current;
      try {
        const wanted = hotkeyFromKeyPress(press);
        const problem = this.hotkey.set(wanted);
        if (problem) {
          const kept = previous ? ` ${previous} stays in effect.` : "";
          this.note("warning", `${problem}.${kept}`);
          throw new Error(`${problem}.${kept}`);
        }
        const next = { ...this.settings, hotkey: wanted };
        try {
          this.store.save(next);
        } catch (e) {
          if (previous) this.hotkey.set(previous);
          throw new Error(`the hotkey could not be saved: ${(e as Error).message}`);
        }
        this.settings = next;
        this.host.log(`hotkey: ${wanted}`);
        return { ok: true };
      } catch (e) {
        return failure(e);
      } finally {
        this.changed();
      }
    });
  }

  captureHotkey(active: boolean): Result {
    if (active) this.hotkey.suspend();
    else this.hotkey.resume();
    this.changed();
    return { ok: true };
  }

  /** `full` also re-tests the encoders and retries a recorder that could not be planned. */
  refreshDevices(full: boolean): Promise<Result> {
    return this.serial(async () => {
      await this.probe(full);
      if (full && this.planProblem) await this.applyPlan();
      this.changed();
      return { ok: true };
    });
  }

  desktop(event: Exclude<DesktopEvent, "hotkey">): void {
    this.service.desktop(event);
  }

  /** Called every few seconds with the system idle time. */
  pollUser(idleSeconds: number): void {
    if (!this.service.gaveUp) return this.returned.reset();
    if (this.returned.update(idleSeconds)) this.service.recover("the user returned after capture had given up");
  }

  shutdown(why: string): Promise<void> {
    this.hotkey.dispose();
    return this.service.shutdown(why);
  }

  view(): AppView {
    const s = this.settings;
    const monitors = monitorChoices(this.monitors, s.monitor);
    const microphones = microphoneChoices(this.microphones, s.microphone);
    return {
      ready: this.ready,
      status: this.service.status(),
      settings: s,
      clipsFolder: this.clipsFolder,
      estimateMb: clipMegabytes(s),
      output: this.describeOutput(),
      monitors: monitors.choices,
      selectedMonitor: monitors.selected,
      microphones: microphones.choices,
      selectedMicrophone: microphones.selected,
      encoders: encoderChoices(this.encoders),
      hotkeyProblem: this.hotkey.problem,
      warnings: this.warnings(),
      notices: this.notices,
      logFile: this.host.logFile,
    };
  }

  private warnings(): string[] {
    const s = this.settings;
    const list: string[] = [];
    if (this.planProblem) list.push(`Cannot record: ${this.planProblem}`);
    if (this.hotkey.problem) list.push(`Hotkey unavailable: ${this.hotkey.problem}. The tray menu and the Save button still work.`);
    if (s.encoder === "software") {
      list.push("PERFORMANCE WARNING: software encoding copies every frame to system memory and encodes on the CPU. Games will lose frames. Use a hardware encoder if you can.");
    }
    const missing = s.monitor && this.monitors.length && !findMonitor(this.monitors, s.monitor);
    if (missing || this.target?.fellBack) {
      list.push(`The chosen monitor (${s.monitor?.label ?? "unknown"}) is not connected. The primary monitor is used instead.`);
    }
    const microphone = s.microphone;
    if (microphone && microphone.id !== "default" && this.ready && !this.microphoneProblem &&
      !this.microphones.some((d) => d.id === microphone.id)) {
      list.push(`The chosen microphone (${microphone.name}) is not connected. It is recorded as silence until it returns.`);
    }
    if (this.monitorProblem) list.push(`Monitors could not be listed: ${this.monitorProblem}`);
    if (this.microphoneProblem) list.push(`Microphones could not be listed: ${this.microphoneProblem}`);
    return list;
  }

  private describeOutput(): string {
    const s = this.settings;
    const monitor = this.target?.monitor
      ?? (s.monitor ? findMonitor(this.monitors, s.monitor) : undefined)
      ?? this.monitors.find((m) => m.primary);
    if (!monitor) return "unknown until the monitors have been listed";
    const size = outputSize(RESOLUTIONS[s.resolution], monitor);
    const capped = size.capped ? ` (capped: the monitor is only ${monitor.width}x${monitor.height}; no upscaling)` : "";
    const encoder = this.activeEncoder ? ` with ${this.activeEncoder}` : "";
    return `${size.width}x${size.height} at ${s.fps} fps${encoder}${capped}`;
  }

  private async probe(full: boolean): Promise<void> {
    const { probes } = this.host;
    const message = (e: unknown) => (e as Error).message;
    if (full || !this.ffmpeg) {
      try {
        this.ffmpeg = await probes.tools();
        this.encoders = await probes.encoders(this.ffmpeg.ffmpeg);
        this.encoders.forEach((r) => this.host.log(`${r.encoder}: ${r.works ? "OK" : "unavailable"} - ${r.reason}`));
        this.toolProblem = "";
        if (!this.ffmpeg.byHandle) this.hooks.say("WARNING: this FFmpeg cannot select a monitor by handle; using its index");
      } catch (e) {
        this.ffmpeg = null;
        this.toolProblem = message(e);
      }
    }
    try {
      this.monitors = await probes.monitors();
      this.monitorProblem = "";
    } catch (e) {
      this.monitorProblem = message(e);
    }
    try {
      this.microphones = await probes.microphones(probes.helper());
      this.microphoneProblem = "";
    } catch (e) {
      this.microphones = [];
      this.microphoneProblem = message(e);
    }
  }

  private plan(): CapturePlan {
    const s = this.settings;
    if (!this.ffmpeg) throw new Error(this.toolProblem || "FFmpeg has not been checked");
    const encoder = selectEncoder(s.encoder, this.encoders);
    const sources = { systemAudio: s.systemAudio, mic: s.microphone?.id ?? null };
    // A missing helper must not turn into silent clips.
    const audio = audioEnabled(sources)
      ? { ...sources, offsetMs: s.audioOffsetMs, helper: this.host.probes.helper() }
      : undefined;
    this.activeEncoder = encoder;
    return {
      clipSeconds: s.clipSeconds,
      config: {
        ffmpeg: this.ffmpeg.ffmpeg, byHandle: this.ffmpeg.byHandle, encoder, audio,
        resolution: RESOLUTIONS[s.resolution], fps: s.fps, bitrateKbps: s.bitrateKbps,
        monitor: s.monitor, onTarget: (t) => this.onTarget(t),
      },
    };
  }

  private async applyPlan(): Promise<void> {
    let next: PlanOrProblem;
    this.target = null;
    this.announcedFallback = false;
    this.activeEncoder = "";
    try {
      next = this.plan();
      this.planProblem = "";
    } catch (e) {
      this.planProblem = (e as Error).message;
      next = { problem: this.planProblem };
    }
    await this.service.configure(next);
  }

  private onTarget(target: CaptureTarget): void {
    this.target = target;
    if (target.fellBack && !this.announcedFallback) {
      this.hooks.say(`WARNING: the chosen monitor is not connected; recording the primary monitor instead`);
    }
    this.announcedFallback = target.fellBack;
    this.changed();
  }

  private makeClipsFolder(): void {
    try {
      mkdirSync(this.clipsFolder, { recursive: true });
    } catch (e) {
      this.hooks.say(`WARNING: the clips folder ${this.clipsFolder} cannot be created: ${(e as Error).message}`);
    }
  }

  private onSaved(r: SaveResult): void {
    const text = `Saved ${path.basename(r.path)} (${r.seconds.toFixed(1)} s)`;
    this.host.log(`saved: ${r.path} (${r.seconds.toFixed(1)} s)`);
    this.note("info", text);
    if (!r.complete) this.hooks.say("WARNING: capture was not delivering at the press; the clip ends at the last finished footage");
    this.alert("saved", "Clip saved", text);
    this.savedListeners.forEach((l) => l());
  }

  private alert(kind: "saved" | "failed", title: string, body: string): void {
    if (this.settings.saveSound) this.host.playSound(kind);
    if (this.settings.notification) this.host.notify(title, body.slice(0, 200));
  }

  private note(level: Notice["level"], text: string): void {
    this.notices = [{ time: new Date().toLocaleTimeString(), level, text: text.slice(0, 600) }, ...this.notices].slice(0, MAX_NOTICES);
    this.changed();
  }

  private changed(): void {
    if (this.service) this.listeners.forEach((l) => l());
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch((e: Error) => this.hooks.say(`ERROR: ${e.stack ?? e.message}`));
    return result;
  }
}
