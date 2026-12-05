import { execFile, spawnSync } from "node:child_process";
import { buildEncoderTestArgs, Encoder } from "./args";

/** Hardware encoders in preference order: the only candidates for automatic selection. */
export const ENCODERS: Encoder[] = ["h264_nvenc", "h264_amf", "h264_qsv"];

export type EncoderSetting = "auto" | "nvenc" | "amf" | "qsv" | "software";

export const ENCODER_BY_SETTING: Record<Exclude<EncoderSetting, "auto">, Encoder> = {
  nvenc: "h264_nvenc", amf: "h264_amf", qsv: "h264_qsv", software: "libx264",
};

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

/** First working hardware encoder in preference order. Throws instead of choosing a software encoder. */
export function chooseEncoder(results: EncoderResult[]): Encoder {
  for (const e of ENCODERS) {
    if (results.some((r) => r.encoder === e && r.works)) return e;
  }
  const detail = results.filter((r) => ENCODERS.includes(r.encoder)).map((r) => `${r.encoder}: ${r.reason}`).join("\n");
  throw new Error(`no working hardware encoder; not falling back to software\n${detail}`);
}

/** The encoder for a setting. An explicit choice that does not work is an error, never replaced. */
export function selectEncoder(setting: EncoderSetting, results: EncoderResult[]): Encoder {
  if (setting === "auto") return chooseEncoder(results);
  const encoder = ENCODER_BY_SETTING[setting];
  const result = results.find((r) => r.encoder === encoder);
  if (result?.works) return encoder;
  throw new Error(
    `the selected encoder ${encoder} is not available: ${result?.reason ?? "it was not tested"}. ` +
    "Choose another encoder; nothing falls back automatically",
  );
}

export function detectEncoders(ffmpeg: string): EncoderResult[] {
  return ENCODERS.map((e) => {
    const r = spawnSync(ffmpeg, buildEncoderTestArgs(e), { encoding: "utf8", timeout: 20000 });
    return parseEncoderTest(e, r.status, r.stderr || r.error?.message || "");
  });
}

function testEncoder(ffmpeg: string, encoder: Encoder): Promise<EncoderResult> {
  return new Promise((resolve) => {
    execFile(ffmpeg, buildEncoderTestArgs(encoder), { encoding: "utf8", timeout: 20000, windowsHide: true }, (error, _out, stderr) => {
      const status = !error ? 0 : typeof error.code === "number" ? error.code : null;
      resolve(parseEncoderTest(encoder, status, stderr || error?.message || ""));
    });
  });
}

/** Tests the hardware encoders and libx264, one at a time, without blocking the event loop. */
export async function detectAllEncoders(ffmpeg: string): Promise<EncoderResult[]> {
  const results: EncoderResult[] = [];
  for (const e of [...ENCODERS, "libx264" as const]) results.push(await testEncoder(ffmpeg, e));
  return results;
}
