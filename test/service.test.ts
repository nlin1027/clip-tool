import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CapturePlan, RecorderService, ServiceHooks, ServiceOptions } from "../src/service/recorderService";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("the service records, pauses, saves, resets its buffer and cleans up", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "clip-test-"));
  let runs = 0;
  let live = 0;
  const saved: string[] = [];
  const errors: string[] = [];
  const hooks: ServiceHooks = {
    log: () => {}, say: () => {}, folder: () => "unused",
    saved: (r) => saved.push(r.path), saveFailed: (e) => errors.push(e.message), gaveUp: () => {},
  };
  const options: ServiceOptions = {
    restartDelayMs: 10,
    factory: (_config, store) => async (runId, onSegment) => {
      runs++;
      live++;
      store.startRun(runId, "f");
      store.add(runId, { file: `r${runId}-seg-00000000.ts`, start: 0, end: 1 }, 100);
      onSegment();
      let end: (reason: string) => void = () => {};
      const exited = new Promise<string>((r) => (end = r));
      return {
        runId, exited,
        async stop() {
          live--;
          store.endRun(runId);
          end("stopped");
        },
      };
    },
    writer: () => async (segments) => {
      if (!segments.length) throw new Error("nothing is buffered yet");
      return `clip of ${segments.length}`;
    },
  };
  const plan = { clipSeconds: 15, config: {} } as unknown as CapturePlan;

  const service = (await RecorderService.open(root, hooks, options))!;
  assert.ok(service);
  assert.equal(await RecorderService.open(root, hooks, options), null, "second recorder refused");
  await service.configure(plan);
  assert.equal(runs, 0, "nothing starts before it is wanted");
  await service.start("test");
  assert.equal(live, 1);
  const first = service.sessionDir!;

  service.desktop("lock");
  assert.equal(service.status().state, "paused");
  await sleep(50);
  assert.equal(live, 0);
  service.desktop("unlock");
  await sleep(80);
  assert.equal(live, 1);

  await service.stop("test");
  assert.equal(service.status().state, "stopped");
  service.desktop("display-change");
  await sleep(80);
  assert.equal(live, 0, "events do not restart a stopped recorder");
  assert.equal((await service.save("test"))?.path, "clip of 2");

  await service.configure(plan);
  assert.notEqual(service.sessionDir, first);
  assert.equal(service.status().segments, 0);
  assert.equal(await service.save("test"), null);

  await service.configure({ problem: "no encoder" });
  await service.start("test");
  assert.deepEqual([service.status().state, service.status().detail], ["failed", "no encoder"]);
  assert.equal(await service.save("test"), null);
  assert.equal(errors[errors.length - 1], "no encoder");

  await service.shutdown("test");
  assert.ok(!existsSync(first));
  assert.deepEqual(saved, ["clip of 2"]);
  rmdirSync(root);
});
