import { spawnSync } from "node:child_process";
import { buildEncoderTestArgs, Encoder } from "./args";

export const ENCODERS: Encoder[] = ["h264_nvenc", "h264_amf", "h264_qsv"];

export interface EncoderResult {
  encoder: Encoder;
  works: boolean;
  reason: string;
}

export function parseEncoderTest(encoder: Encoder, status: number | null, stderr: string): EncoderResult {
  if (status === 0) return { encoder, works: true, reason: "test encode succeeded" };
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const reason = lines.slice(0, 3).join(" | ") || (status === null ? "timed out or did not start" : `exit code ${status}`);
  return { encoder, works: false, reason };
}

/** First working encoder in preference order. Throws instead of choosing a software encoder. */
export function chooseEncoder(results: EncoderResult[]): Encoder {
  for (const e of ENCODERS) {
    if (results.some((r) => r.encoder === e && r.works)) return e;
  }
  const detail = results.map((r) => `${r.encoder}: ${r.reason}`).join("\n");
  throw new Error(`no working hardware encoder; not falling back to software\n${detail}`);
}

export function detectEncoders(ffmpeg: string): EncoderResult[] {
  return ENCODERS.map((e) => {
    const r = spawnSync(ffmpeg, buildEncoderTestArgs(e), { encoding: "utf8", timeout: 20000 });
    return parseEncoderTest(e, r.status, r.stderr || r.error?.message || "");
  });
}
