import { test } from "node:test";
import assert from "node:assert/strict";
import { RestartPolicy, StallMonitor } from "../src/supervisor/policy";
import { RunHandle, Supervisor } from "../src/supervisor/supervisor";

test("backoff grows, then gives up; reset starts afresh", () => {
  const policy = new RestartPolicy([10, 20]);
  assert.deepEqual(policy.failed(), { action: "retry", delayMs: 10, attempt: 1 });
  assert.deepEqual(policy.failed(), { action: "retry", delayMs: 20, attempt: 2 });
  assert.deepEqual(policy.failed(), { action: "giveUp" });
  policy.reset();
  assert.equal(policy.failed().action, "retry");
});

const limits = { nudgeAfterMs: 100, nudgeEveryMs: 50, stallAfterMs: 400, startupMs: 600 };

test("silence first asks for a repaint and only then counts as a stall", () => {
  const m = new StallMonitor(0, limits);
  assert.equal(m.check(50), "ok");
  assert.equal(m.check(100), "nudge");
  assert.equal(m.check(120), "ok", "not nudged again too soon");
  assert.equal(m.check(150), "nudge");
  assert.equal(m.check(500), "nudge", "start-up gets longer");
  assert.equal(m.check(600), "stalled");
  m.progress(600);
  assert.equal(m.check(650), "ok");
  assert.equal(m.check(1000), "stalled");
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(condition: () => boolean) {
  for (let i = 0; i < 400 && !condition(); i++) await wait(5);
  assert.ok(condition(), "condition not reached");
}

function fakeRuns() {
  const runs: { handle: RunHandle; crash: () => void; stopped: boolean }[] = [];
  const factory = async (runId: number): Promise<RunHandle> => {
    let end: (reason: string) => void = () => {};
    const exited = new Promise<string>((r) => (end = r));
    const run = {
      stopped: false,
      crash: () => end("crash"),
      handle: {
        runId,
        exited,
        stop: async () => {
          run.stopped = true;
          end("stopped");
          await exited;
        },
      },
    };
    runs.push(run);
    return run.handle;
  };
  return { runs, factory };
}

const quiet = { log: () => {}, nudge: () => {}, gaveUp: () => {} };

test("crashes are retried a limited number of times; a requested restart tries again", async () => {
  const { runs, factory } = fakeRuns();
  const given: string[] = [];
  const s = new Supervisor(factory, { ...quiet, gaveUp: (r) => given.push(r) }, { policy: new RestartPolicy([1, 1]) });
  await s.restart("start");
  for (let i = 1; i <= 3; i++) {
    await until(() => runs.length === i && s.currentRunId === i);
    runs[i - 1].crash();
  }
  await until(() => s.state === "failed");
  assert.equal(runs.length, 3);
  assert.deepEqual(given, ["crash"]);
  await s.restart("user");
  assert.equal(runs.length, 4);
  await s.stop("done");
  assert.equal(runs[3].stopped, true);
});

test("a deliberate stop or restart is not treated as a failure", async () => {
  const { runs, factory } = fakeRuns();
  const s = new Supervisor(factory, quiet, { policy: new RestartPolicy([]) });
  await s.restart("start");
  await s.restart("display change");
  assert.equal(runs.length, 2);
  assert.equal(runs[0].stopped, true);
  await s.stop("quit");
  await wait(20);
  assert.equal(s.state, "stopped");
  assert.equal(runs.length, 2);
});

test("a stalled run is nudged, stopped and replaced", async () => {
  const { runs, factory } = fakeRuns();
  let nudges = 0;
  const s = new Supervisor(factory, { ...quiet, nudge: () => nudges++ }, {
    policy: new RestartPolicy([1]),
    limits: { nudgeAfterMs: 10, nudgeEveryMs: 5, stallAfterMs: 40, startupMs: 40 },
    tickMs: 5,
  });
  await s.restart("start");
  await until(() => runs.length === 2);
  assert.ok(nudges > 0);
  assert.equal(runs[0].stopped, true);
  await s.stop("done");
});

test("a start that throws also counts against the limit", async () => {
  let attempts = 0;
  const s = new Supervisor(async () => {
    attempts++;
    throw new Error("no monitor");
  }, quiet, { policy: new RestartPolicy([1, 1]) });
  await s.restart("start");
  await until(() => s.state === "failed");
  assert.equal(attempts, 3);
});
