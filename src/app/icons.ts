/** Tray icons drawn into pixel buffers; shape as well as colour tells the states apart. Pure. */
import type { IconKind } from "./status";

export const ICON_SIZE = 32;

type Rgb = [number, number, number];

/** Coordinates run from -1 to 1 across the icon. */
type Shape = (x: number, y: number) => Rgb | null;

const RED: Rgb = [225, 45, 45];
const ORANGE: Rgb = [240, 140, 20];
const YELLOW: Rgb = [250, 200, 40];
const GREY: Rgb = [150, 150, 150];
const WHITE: Rgb = [255, 255, 255];

const SHAPES: Record<IconKind, Shape> = {
  // Filled red dot.
  recording: (x, y) => (Math.hypot(x, y) <= 0.85 ? RED : null),
  // Orange ring with a centre dot.
  busy: (x, y) => {
    const r = Math.hypot(x, y);
    return (r <= 0.85 && r >= 0.55) || r <= 0.25 ? ORANGE : null;
  },
  // Two yellow bars.
  paused: (x, y) => (Math.abs(y) <= 0.75 && Math.abs(x) >= 0.2 && Math.abs(x) <= 0.65 ? YELLOW : null),
  // Empty grey ring.
  stopped: (x, y) => {
    const r = Math.hypot(x, y);
    return r <= 0.85 && r >= 0.58 ? GREY : null;
  },
  // Warning triangle with an exclamation mark.
  failed: (x, y) => {
    if (y < -0.9 || y > 0.8 || Math.abs(x) > (y + 0.9) * 0.58) return null;
    const mark = Math.abs(x) <= 0.12 && ((y >= -0.35 && y <= 0.25) || (y >= 0.42 && y <= 0.64));
    return mark ? WHITE : RED;
  },
};

/** BGRA with premultiplied alpha, as `nativeImage.createFromBitmap` expects on Windows. */
export function iconPixels(kind: IconKind, size = ICON_SIZE): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0, 0];
      for (let i = 0; i < samples * samples; i++) {
        const x = ((px + ((i % samples) + 0.5) / samples) / size) * 2 - 1;
        const y = ((py + (Math.floor(i / samples) + 0.5) / samples) / size) * 2 - 1;
        const colour = SHAPES[kind](x, y);
        if (!colour) continue;
        sum[0] += colour[2];
        sum[1] += colour[1];
        sum[2] += colour[0];
        sum[3] += 255;
      }
      for (let c = 0; c < 4; c++) pixels[(py * size + px) * 4 + c] = Math.round(sum[c] / (samples * samples));
    }
  }
  return pixels;
}
