import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCaptureArgs, buildFilterGraph, CaptureOptions } from "../src/recorder/args";
import { summarise } from "../src/recorder/probe";

const base: CaptureOptions = {
  pipeline: "gfxcapture", encoder: "h264_nvenc", monitor: { hmonitor: "65537" },
  width: 1280, height: 720, fps: 30, bitrateKbps: 5000, keyframeSeconds: 1,
  durationSeconds: 5, output: "out.mp4",
};
const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("gfxcapture graph scales on the GPU with aspect preserved", () => {
  const graph = buildFilterGraph(base);
  assert.equal(graph, "gfxcapture=hmonitor=65537:max_framerate=30:width=1280:height=720:resize_mode=scale_aspect,fps=30,setparams=range=tv:colorspace=smpte170m:color_primaries=bt709:color_trc=bt709[v]");
  assert.doesNotMatch(graph, /hwdownload|,scale=/);
});

test("5 Mbps, 1 s keyframes, no software encoder", () => {
  const args = buildCaptureArgs({ ...base, fps: 60 });
  assert.equal(valueOf(args, "-b:v"), "5000k");
  assert.equal(valueOf(args, "-g"), "60");
  assert.equal(valueOf(args, "-c:v"), "h264_nvenc");
  assert.equal(args[args.length - 1], "out.mp4");
  assert.ok(!args.includes("libx264"));
});

test("ddagrab needs an output index and never downloads frames", () => {
  assert.throws(() => buildFilterGraph({ ...base, pipeline: "ddagrab" }));
  const graph = buildFilterGraph({ ...base, pipeline: "ddagrab", monitor: { index: 1 } });
  assert.match(graph, /^ddagrab=output_idx=1:/);
  assert.doesNotMatch(graph, /hwdownload/);
});

test("invalid options and QSV are rejected", () => {
  assert.throws(() => buildCaptureArgs({ ...base, width: 1281 }));
  assert.throws(() => buildCaptureArgs({ ...base, fps: Number.NaN }));
  assert.throws(() => buildCaptureArgs({ ...base, encoder: "h264_qsv" }), /not implemented/);
});

test("ffprobe summary reports keyframe spacing and missing color tags", () => {
  const s = summarise(JSON.stringify({
    streams: [{ codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "30/1", color_range: "tv" }],
    format: { duration: "2.0" },
    frames: [{ key_frame: 1, pts_time: "0" }, { key_frame: 0, pts_time: "0.5" }, { key_frame: 1, pts_time: "1" }],
  }));
  assert.deepEqual(s.keyframeIntervals, { min: 1, max: 1 });
  assert.equal(s.color.space, "unset");
  assert.equal(s.frameRate, 30);
});
