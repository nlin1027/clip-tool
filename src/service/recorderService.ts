/**
 * The recorder as a service, shared by the command-line program and the app: one buffer session at a
 * time, its supervisor and saver, pausing for system events, and a clean shutdown.
 */
import { unlinkSync } from "node:fs";
import * as path from "node:path";
import { cleanStaleSessions, createSessionDir, removeSessionDir } from "../buffer/sessionDir";
import { SegmentStore } from "../buffer/store";
import { DesktopEvent } from "../platform/hotkey";
import { acquireLock, lockName } from "../platform/singleInstance";
import { CaptureConfig, captureFactory, clock } from "../recorder/captureRun";
import { DEFAULT_COORDINATOR, SaveCoordinator, SaveResult, Writer } from "../saver/coordinator";
import { saveClip } from "../saver/save";
import { RunFactory, Supervisor } from "../supervisor/supervisor";

/** Extra footage kept beyond the clip length. */
const SPARE_SECONDS = 5;

export interface CapturePlan {
  config: Omit<CaptureConfig, "sessionDir">;
  clipSeconds: number;
}

/** A plan, or why nothing can be recorded with the current settings. */
export type PlanOrProblem = CapturePlan | { problem: string };

export type RecorderState = "stopped" | "starting" | "recording" | "restarting" | "paused" | "failed";

export interface ServiceStatus {
  state: RecorderState;
  /** Why it is paused or failed. */
  detail: string;
  /** Whether the user wants it to record. */
  wanted: boolean;
  bufferedSeconds: number;
  segments: number;
}

export interface ServiceHooks {
  /** Log file only. */
  log(message: string): void;
  /** Something the user should see; also logged by the caller. */
  say(message: string): void;
  /** Causes a repaint on a static screen, where the host can do that. */
  nudge?(): void;
  /** The clips folder at the time a clip is written. */
  folder(): string;
  saved(result: SaveResult): void;
  saveFailed(error: Error): void;
  /** Retries are exhausted. */
  gaveUp(reason: string): void;
  /** The status may differ from before. */
  changed?(): void;
}

export interface ServiceOptions {
  restartDelayMs?: number;
  /** Replaceable for tests. */
  factory?: (config: CaptureConfig, store: SegmentStore, hooks: ServiceHooks) => RunFactory;
  writer?: (plan: CapturePlan, sessionDir: string, folder: () => string) => Writer;
}

interface Session {
  dir: string;
  store: SegmentStore;
  supervisor: Supervisor;
  coordinator: SaveCoordinator;
}

const realFactory: NonNullable<ServiceOptions["factory"]> = (config, store, hooks) =>
  captureFactory(config, store, (m) => hooks.log(m), (m) => hooks.say(m));

const realWriter: NonNullable<ServiceOptions["writer"]> = (plan, sessionDir, folder) =>
  (segments, date) => saveClip({ ffmpeg: plan.config.ffmpeg, sessionDir, segments, folder: folder(), date });

export class RecorderService {
  /** Takes the single-recorder lock and removes leftovers; null if another recorder holds the lock. */
  static async open(bufferRoot: string, hooks: ServiceHooks, options: ServiceOptions = {}): Promise<RecorderService | null> {
    const unlock = await acquireLock(lockName(bufferRoot));
    if (!unlock) return null;
    cleanStaleSessions(bufferRoot, (m) => hooks.say(`WARNING: ${m}`));
    return new RecorderService(bufferRoot, unlock, hooks, options);
  }

  private session: Session | null = null;
  private problem = "";
  private failure = "";
  private wanted = false;
  /** Reasons for which capture is deliberately off. */
  private readonly paused = new Set<string>();
  private restartTimer: NodeJS.Timeout | undefined;
  private readonly heartbeat: NodeJS.Timeout;
  private operations: Promise<void> = Promise.resolve();
  private readonly retiring = new Set<Promise<void>>();
  private closing: Promise<void> | null = null;
  private lastKey = "";

  private constructor(
    private readonly bufferRoot: string,
    private readonly unlock: () => void,
    private readonly hooks: ServiceHooks,
    private readonly options: ServiceOptions,
  ) {
    // Fallback for a sleep that was not announced: the wall clock jumps.
    let lastBeat = Date.now();
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      if (now - lastBeat > 20000) {
        this.session?.store.newEpoch();
        this.resume("sleep", "system clock jumped (sleep?)");
      }
      lastBeat = now;
      this.notice();
    }, 1000);
  }

  get sessionDir(): string | null {
    return this.session?.dir ?? null;
  }

  /** Replaces the capture settings. Whatever was buffered is discarded; pending saves finish. */
  configure(next: PlanOrProblem): Promise<void> {
    return this.enqueue(async () => {
      if (this.closing) return;
      clearTimeout(this.restartTimer);
      await this.retire("settings changed");
      this.failure = "";
      if ("problem" in next) {
        this.problem = next.problem;
        this.hooks.say(`ERROR: cannot record: ${next.problem}`);
        return;
      }
      this.problem = "";
      try {
        this.session = this.createSession(next);
      } catch (e) {
        this.problem = `could not create the temporary buffer: ${(e as Error).message}`;
        this.hooks.say(`ERROR: cannot record: ${this.problem}`);
        return;
      }
      if (this.wanted && !this.paused.size) await this.session.supervisor.restart("new settings");
    });
  }

  /** Starts, or restarts by request. Also clears any pause. */
  start(reason: string): Promise<void> {
    this.wanted = true;
    this.paused.clear();
    this.failure = "";
    return this.enqueue(async () => {
      if (this.wanted && !this.closing) await this.session?.supervisor.restart(reason);
    });
  }

  /** Stops recording; what is buffered can still be saved. */
  stop(reason: string): Promise<void> {
    this.wanted = false;
    clearTimeout(this.restartTimer);
    return this.enqueue(async () => {
      if (!this.session || this.wanted) return;
      await this.session.coordinator.selectionsDone();
      await this.session.supervisor.stop(reason);
    });
  }

  /** Never rejects: the outcome is reported through the hooks and returned (null if it failed). */
  save(source: string): Promise<SaveResult | null> {
    if (this.closing) return Promise.resolve(null);
    const pressAt = clock();
    const date = new Date();
    this.hooks.say(`save requested (${source})`);
    const session = this.session;
    const result = session
      ? session.coordinator.save(pressAt, date, session.supervisor.currentRunId)
      : Promise.reject<SaveResult>(new Error(this.problem || "nothing is buffered yet"));
    return result.then(
      (r) => {
        this.hooks.saved(r);
        return r;
      },
      (e: Error) => {
        this.hooks.saveFailed(e);
        return null;
      },
    );
  }

  desktop(event: Exclude<DesktopEvent, "hotkey">): void {
    this.hooks.log(`desktop event: ${event}`);
    switch (event) {
      case "display-change": return this.scheduleRestart("display change");
      case "sleep":
        this.session?.store.newEpoch();
        return this.pause("sleep");
      case "wake": return this.resume("sleep", "wake from sleep");
      case "lock": return this.pause("lock");
      case "unlock": return this.resume("lock", "session unlocked");
      case "display-off": return this.pause("display-off");
      case "display-on": return this.resume("display-off", "display on");
    }
  }

  /** True once the supervisor has used up its retries. */
  get gaveUp(): boolean {
    return this.wanted && !this.paused.size && this.session?.supervisor.state === "failed";
  }

  /** One more limited round of retries after giving up. */
  recover(reason: string): void {
    if (!this.gaveUp || this.closing) return;
    this.failure = "";
    void this.session!.supervisor.restart(reason);
  }

  status(): ServiceStatus {
    const base = {
      wanted: this.wanted,
      bufferedSeconds: this.session?.store.bufferedSeconds() ?? 0,
      segments: this.session?.store.list().length ?? 0,
    };
    const is = (state: RecorderState, detail = "") => ({ ...base, state, detail });
    if (!this.wanted) return is("stopped", this.problem);
    if (this.problem) return is("failed", this.problem);
    if (this.paused.size) return is("paused", [...this.paused].join(", "));
    switch (this.session?.supervisor.state) {
      case "recording": return is("recording");
      case "waiting": return is("restarting", this.failure);
      case "failed": return is("failed", this.failure);
      default: return is("starting");
    }
  }

  /** Finishes pending saves, stops capture, removes the buffer and releases the lock. */
  shutdown(why: string): Promise<void> {
    if (this.closing) return this.closing;
    clearInterval(this.heartbeat);
    clearTimeout(this.restartTimer);
    const done = this.enqueue(async () => {
      this.hooks.log(`recorder shutting down: ${why}`);
      await this.retire("quit");
      await Promise.all([...this.retiring]);
      this.unlock();
    });
    this.closing = done;
    return done;
  }

  private createSession(plan: CapturePlan): Session {
    const dir = createSessionDir(this.bufferRoot);
    const store = new SegmentStore(plan.clipSeconds + SPARE_SECONDS, (file) => {
      try {
        unlinkSync(path.join(dir, file));
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT";
      }
    });
    const factory = (this.options.factory ?? realFactory)({ ...plan.config, sessionDir: dir }, store, this.hooks);
    const supervisor = new Supervisor(
      async (runId, onSegment) => {
        try {
          return await factory(runId, () => {
            onSegment();
            this.notice();
          });
        } catch (e) {
          this.failure = (e as Error).message;
          throw e;
        }
      },
      {
        log: (m) => {
          const failed = /^capture failed: (.*)/.exec(m);
          if (failed) this.failure = failed[1];
          this.hooks.say(m);
        },
        nudge: () => this.hooks.nudge?.(),
        gaveUp: (reason) => {
          this.failure = reason;
          this.hooks.gaveUp(reason);
          this.notice();
        },
      },
    );
    const writer = (this.options.writer ?? realWriter)(plan, dir, () => this.hooks.folder());
    const coordinator = new SaveCoordinator(store, writer, { ...DEFAULT_COORDINATOR, clipSeconds: plan.clipSeconds });
    return { dir, store, supervisor, coordinator };
  }

  /** Stops the current session. Its saves are written, and its folder removed, in the background. */
  private async retire(reason: string): Promise<void> {
    const old = this.session;
    if (!old) return;
    // Keep recording until every pending save has its last segment.
    await old.coordinator.selectionsDone();
    this.session = null;
    await old.supervisor.stop(reason);
    const finished = old.coordinator.drain().then(() => {
      if (!removeSessionDir(old.dir)) this.hooks.say(`WARNING: could not completely remove ${old.dir}`);
    });
    this.retiring.add(finished);
    void finished.then(() => this.retiring.delete(finished));
  }

  private pause(reason: string): void {
    if (this.closing || this.paused.has(reason)) return;
    this.paused.add(reason);
    clearTimeout(this.restartTimer);
    if (this.paused.size === 1) void this.session?.supervisor.stop(reason);
    this.notice();
  }

  private resume(reason: string, event: string): void {
    this.paused.delete(reason);
    this.scheduleRestart(event);
    this.notice();
  }

  /** Debounced, because Windows reports display and power changes in bursts. */
  private scheduleRestart(reason: string): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (!this.closing && this.wanted && !this.paused.size) void this.session?.supervisor.restart(reason);
    }, this.options.restartDelayMs ?? 2000);
  }

  private notice(): void {
    if (!this.hooks.changed) return;
    const s = this.status();
    const key = `${s.state}|${s.detail}|${Math.round(s.bufferedSeconds)}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.hooks.changed();
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.operations.then(work).then(() => this.notice());
    this.operations = next.catch((e: Error) => this.hooks.say(`ERROR: recorder: ${e.stack ?? e.message}`));
    return this.operations;
  }
}
