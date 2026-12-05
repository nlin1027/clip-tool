import { appendFileSync } from "node:fs";
import { startCapture } from "../recorder/ffmpeg";
import { parseFlags, prepareSession, requestFromFlags } from "../recorder/session";

async function main() {
  const request = requestFromFlags(parseFlags(process.argv.slice(2)));
  const s = prepareSession(request);
  s.notes.forEach((n) => console.log(n));
  console.log(`command: ${s.ffmpeg} ${s.args.map((a) => JSON.stringify(a)).join(" ")}`);
  console.log(`recording ${request.durationSeconds}s (Ctrl+C stops early)...`);

  const capture = startCapture(s.ffmpeg, s.args, s.logFile, (request.durationSeconds + 20) * 1000);
  const onSignal = () => capture.stop();
  process.on("SIGINT", onSignal);
  try {
    await capture.done;
  } finally {
    process.off("SIGINT", onSignal);
    appendFileSync(s.logFile, `\n${s.notes.join("\n")}\n`);
    console.log(`log: ${s.logFile}`);
  }
  console.log(`output: ${s.output}`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
