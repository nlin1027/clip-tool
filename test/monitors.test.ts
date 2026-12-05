import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMonitorJson, selectPrimary } from "../src/recorder/monitors";

const left = { index: 0, hmonitor: "111", x: -1920, y: 0, width: 1920, height: 1080, primary: false };
const main = { index: 1, hmonitor: "222", x: 0, y: 0, width: 1920, height: 1080, primary: true };

test("primary is chosen by flag, not by position in the list", () => {
  assert.equal(selectPrimary(parseMonitorJson(JSON.stringify([left, main]))).hmonitor, "222");
});

test("a single object is accepted", () => {
  assert.equal(parseMonitorJson(JSON.stringify(main)).length, 1);
});

test("inconsistent data is rejected rather than guessed", () => {
  assert.throws(() => selectPrimary([left]));
  assert.throws(() => selectPrimary([main, { ...main, index: 2 }]));
  assert.throws(() => selectPrimary([{ ...main, x: 5 }]));
  assert.throws(() => parseMonitorJson('[{"index":0}]'));
});
