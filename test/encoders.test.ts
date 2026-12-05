import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseEncoder, parseEncoderTest } from "../src/recorder/encoders";

test("exit status decides whether an encoder works", () => {
  assert.equal(parseEncoderTest("h264_nvenc", 0, "").works, true);
  const bad = parseEncoderTest("h264_amf", 1, "DLL amfrt64.dll failed to open\r\n\r\nError\r\n");
  assert.equal(bad.works, false);
  assert.match(bad.reason, /amfrt64/);
  assert.match(parseEncoderTest("h264_qsv", null, "").reason, /did not start/);
});

test("preference order, and no software fallback", () => {
  const ok = (e: "h264_nvenc" | "h264_amf") => parseEncoderTest(e, 0, "");
  assert.equal(chooseEncoder([ok("h264_amf"), ok("h264_nvenc")]), "h264_nvenc");
  assert.throws(() => chooseEncoder([parseEncoderTest("h264_nvenc", 1, "x")]), /not falling back/);
});
