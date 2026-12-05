/**
 * `npm run build-helper`: compiles the native audio helper and the test stimulus with MinGW-w64 g++
 * into build\ (not committed). Set CXX to use another compiler.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { HELPER_DIR } from "../audio/helper";
import { ROOT } from "../recorder/ffmpeg";

const MSYS2_GXX = "C:\\msys64\\ucrt64\\bin\\g++.exe";

function main(): void {
  const cxx = process.env.CXX || (existsSync(MSYS2_GXX) ? MSYS2_GXX : "g++");
  const env = { ...process.env };
  if (path.isAbsolute(cxx)) {
    // The compiler's own DLLs live next to it.
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[key] = `${path.dirname(cxx)};${env[key] ?? ""}`;
  }
  mkdirSync(HELPER_DIR, { recursive: true });
  const targets: [string, string, string[]][] = [
    ["audio-helper", "audio-helper.cpp", ["-lole32", "-lavrt", "-luuid", "-lshell32", "-lwinmm"]],
    ["stimulus", "stimulus.cpp", ["-lole32", "-luuid", "-lshell32", "-luser32", "-lgdi32", "-lwinmm"]],
  ];
  for (const [name, source, libs] of targets) {
    const args = [
      "-O2", "-std=c++17", "-Wall", "-Wextra", "-Wno-missing-field-initializers", "-static", "-s",
      path.join(ROOT, "native", source), "-o", path.join(HELPER_DIR, `${name}.exe`), ...libs,
    ];
    console.log(`${cxx} ${args.join(" ")}`);
    const r = spawnSync(cxx, args, { stdio: "inherit", env });
    if (r.error) throw new Error(`cannot run ${cxx}: ${r.error.message}. Install MinGW-w64 g++ or set CXX.`);
    if (r.status !== 0) throw new Error(`compiling ${source} failed (${r.status})`);
  }
  console.log(`built into ${HELPER_DIR}`);
}

try {
  main();
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
