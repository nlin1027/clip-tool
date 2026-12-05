/** Keeps one capture run alive: restarts after failures and stalls, and on request. */
import { performance } from "node:perf_hooks";
import { RestartPolicy, StallLimits, StallMonitor, STALL_LIMITS } from "./policy";

export interface RunHandle {
  runId: number;
  /** Resolves exactly once, after the process is gone and all its segments were delivered. */
  exited: Promise<string>;
  /** Asks for a clean finish and kills the process if that takes too long. */
  stop(): Promise<void>;
}

export type RunFactory = (runId: number, onSegment: () => void) => Promise<RunHandle>;

export interface SupervisorHooks {
  log(message: string): void;
  nudge(): void;
  gaveUp(reason: string): void;
}

export interface SupervisorOptions {
  policy?: RestartPolicy;
  limits?: StallLimits;
  /** A run that has been producing this long clears the failure count. */
  healthyAfterMs?: number;
  tickMs?: number;
}

export type State = "stopped" | "starting" | "recording" | "waiting" | "failed";

export class Supervisor {
  state: State = "stopped";
  private wanted = false;
  private nextRunId = 1;
  private run: RunHandle | null = null;
  private monitor: StallMonitor | null = null;
  private retryTimer: NodeJS.Timeout | undefined;
  private ticker: NodeJS.Timeout | undefined;
  private operations: Promise<void> = Promise.resolve();
  private readonly policy: RestartPolicy;
  private readonly limits: StallLimits;

  constructor(
    private readonly factory: RunFactory,
    private readonly hooks: SupervisorHooks,
    private readonly options: SupervisorOptions = {},
  ) {
    this.policy = options.policy ?? new RestartPolicy();
    this.limits = options.limits ?? STALL_LIMITS;
  }

  /** The run that is currently capturing, if any. */
  get currentRunId(): number | null {
    return this.run?.runId ?? null;
  }

  /** Planned (re)start: first start, user request, display change, wake-up. Clears the failure count. */
  restart(reason: string): Promise<void> {
    this.wanted = true;
    return this.enqueue(async () => {
      if (!this.wanted) return;
      this.hooks.log(`capture (re)start: ${reason}`);
      this.policy.reset();
      await this.endRun();
      await this.launch();
    });
  }

  stop(reason: string): Promise<void> {
    this.wanted = false;
    return this.enqueue(async () => {
      this.hooks.log(`capture stop: ${reason}`);
      await this.endRun();
      this.state = "stopped";
    });
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.operations.then(work);
    this.operations = next.catch((e: Error) => this.hooks.log(`supervisor error: ${e.stack ?? e.message}`));
    return this.operations;
  }

  private async endRun(): Promise<void> {
    clearTimeout(this.retryTimer);
    clearInterval(this.ticker);
    const run = this.run;
    this.run = null;
    if (run) {
      await run.stop();
      await run.exited;
    }
  }

  private async launch(): Promise<void> {
    if (!this.wanted) return;
    this.state = "starting";
    const runId = this.nextRunId++;
    const monitor = new StallMonitor(performance.now(), this.limits);
    this.monitor = monitor;
    let firstSegmentAt: number | null = null;
    let run: RunHandle;
    try {
      run = await this.factory(runId, () => {
        const now = performance.now();
        monitor.progress(now);
        firstSegmentAt ??= now;
        if (this.run?.runId === runId) this.state = "recording";
        if (now - firstSegmentAt >= (this.options.healthyAfterMs ?? 20000)) this.policy.reset();
      });
    } catch (e) {
      this.failure(`could not start capture: ${(e as Error).message}`);
      return;
    }
    this.run = run;
    this.ticker = setInterval(() => this.tick(run), this.options.tickMs ?? 250);
    void run.exited.then((reason) =>
      this.enqueue(async () => {
        if (this.run !== run) return; // stopped on purpose
        clearInterval(this.ticker);
        this.run = null;
        this.failure(reason);
      }),
    );
  }

  private tick(run: RunHandle): void {
    if (this.run !== run || !this.monitor) return;
    const health = this.monitor.check(performance.now());
    if (health === "nudge") this.hooks.nudge();
    if (health !== "stalled") return;
    clearInterval(this.ticker);
    void this.enqueue(async () => {
      if (this.run !== run) return;
      await this.endRun();
      this.failure("capture stalled: no finished segment, even after requesting a repaint");
    });
  }

  private failure(reason: string): void {
    if (!this.wanted) {
      this.state = "stopped";
      return;
    }
    const decision = this.policy.failed();
    if (decision.action === "giveUp") {
      this.state = "failed";
      this.hooks.gaveUp(reason);
      return;
    }
    this.state = "waiting";
    this.hooks.log(`capture failed: ${reason}\nretry ${decision.attempt} in ${decision.delayMs} ms`);
    this.retryTimer = setTimeout(() => {
      void this.enqueue(async () => {
        if (this.state === "waiting") await this.launch();
      });
    }, decision.delayMs);
  }
}
