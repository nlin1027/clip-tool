/** Pure restart, backoff and stall decisions. */

export type Decision = { action: "retry"; delayMs: number; attempt: number } | { action: "giveUp" };

export const BACKOFF_MS = [500, 1000, 2000, 5000, 10000];

export class RestartPolicy {
  private failures = 0;

  constructor(private readonly delays: readonly number[] = BACKOFF_MS) {}

  /** One retry per entry in `delays`; the next failure gives up. */
  failed(): Decision {
    if (this.failures >= this.delays.length) return { action: "giveUp" };
    const delayMs = this.delays[this.failures++];
    return { action: "retry", delayMs, attempt: this.failures };
  }

  /** A run lasted long enough, or the environment changed: start counting afresh. */
  reset(): void {
    this.failures = 0;
  }
}

export interface StallLimits {
  /** Silence after which a repaint is requested, in case the screen is merely static. */
  nudgeAfterMs: number;
  nudgeEveryMs: number;
  /** Silence after which the capture is considered lost. */
  stallAfterMs: number;
  /** Allowed time until the first segment. */
  startupMs: number;
}

export const STALL_LIMITS: StallLimits = { nudgeAfterMs: 1600, nudgeEveryMs: 500, stallAfterMs: 10000, startupMs: 15000 };

export type Health = "ok" | "nudge" | "stalled";

export class StallMonitor {
  private last: number;
  private lastNudge = -Infinity;
  private produced = false;

  constructor(startedAt: number, private readonly limits: StallLimits = STALL_LIMITS) {
    this.last = startedAt;
  }

  progress(now: number): void {
    this.last = now;
    this.produced = true;
  }

  check(now: number): Health {
    const silent = now - this.last;
    if (silent >= (this.produced ? this.limits.stallAfterMs : this.limits.startupMs)) return "stalled";
    if (silent >= this.limits.nudgeAfterMs && now - this.lastNudge >= this.limits.nudgeEveryMs) {
      this.lastNudge = now;
      return "nudge";
    }
    return "ok";
  }
}
