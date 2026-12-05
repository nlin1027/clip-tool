import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync } from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ROOT, runTool, VENDOR_DIR } from "../recorder/ffmpeg";

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

function checkCapabilities(ffmpeg: string): void {
  const filters = runTool(ffmpeg, ["-hide_banner", "-filters"]);
  const encoders = runTool(ffmpeg, ["-hide_banner", "-encoders"]);
  const missing = [
    ...["gfxcapture", "ddagrab", "scale_d3d11"].filter((f) => !new RegExp(`\\s${f}\\s`).test(filters)),
    ...["h264_nvenc"].filter((e) => !new RegExp(`\\s${e}\\s`).test(encoders)),
  ];
  if (missing.length) throw new Error(`downloaded build is missing: ${missing.join(", ")}`);
}

async function main() {
  const pin = JSON.parse(readFileSync(path.join(ROOT, "ffmpeg.pin.json"), "utf8"));
  if (!/^[0-9a-f]{64}$/i.test(pin.sha256 ?? "")) {
    throw new Error("ffmpeg.pin.json has no SHA-256 pinned; refusing to download. See docs/ffmpeg-license.md.");
  }
  if (existsSync(VENDOR_DIR)) throw new Error(`${VENDOR_DIR} already exists; remove it first to re-fetch`);

  const vendor = path.dirname(VENDOR_DIR);
  mkdirSync(vendor, { recursive: true });
  const downloadDir = mkdtempSync(path.join(vendor, "download-"));
  const extractDir = mkdtempSync(path.join(vendor, "extract-"));
  const zip = path.join(downloadDir, "ffmpeg.zip");

  console.log(`downloading ${pin.url}`);
  const response = await fetch(pin.url);
  if (!response.ok || !response.body) throw new Error(`download failed: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body as any), createWriteStream(zip));

  const actual = await sha256(zip);
  if (actual !== pin.sha256.toLowerCase()) {
    throw new Error(`SHA-256 mismatch: expected ${pin.sha256}, got ${actual}. File left in ${downloadDir}, not extracted.`);
  }

  const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  runTool(tar, ["-xf", zip, "-C", extractDir], 300000);
  const entries = readdirSync(extractDir);
  if (entries.length !== 1) throw new Error(`unexpected archive layout in ${extractDir}`);
  const root = path.join(extractDir, entries[0]);
  checkCapabilities(path.join(root, "bin", "ffmpeg.exe"));
  renameSync(root, VENDOR_DIR);
  console.log(`FFmpeg ${pin.version} ready in ${VENDOR_DIR}. You may delete ${downloadDir} and ${extractDir}.`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
