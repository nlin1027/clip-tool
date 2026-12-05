/** Part of `npm run build`: puts the page and style sheet next to the compiled window scripts. */
import { copyFileSync, mkdirSync } from "node:fs";
import * as path from "node:path";
import { ROOT } from "../recorder/ffmpeg";

const from = path.join(ROOT, "src", "ui");
const to = path.join(ROOT, "dist", "src", "ui");
mkdirSync(to, { recursive: true });
for (const name of ["index.html", "style.css"]) copyFileSync(path.join(from, name), path.join(to, name));
