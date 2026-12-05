/** Pure maths for the audio checks: flash and beep onsets, their offsets, drift, and tone continuity. */

export interface FrameLuma {
  time: number;
  luma: number;
}

/** Output of `-vf signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`. */
export function parseLumaLog(text: string): FrameLuma[] {
  const frames: FrameLuma[] = [];
  let time: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const t = /pts_time:\s*(-?[\d.]+)/.exec(line);
    if (t) {
      time = Number(t[1]);
      continue;
    }
    const y = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(line);
    if (y && time !== null) {
      frames.push({ time, luma: Number(y[1]) });
      time = null;
    }
  }
  return frames;
}

/** Times of the first bright frame after a dark one. Anything in between changes nothing. */
export function flashOnsets(frames: readonly FrameLuma[], dark = 60, bright = 180): number[] {
  const onsets: number[] = [];
  let armed = false;
  for (const f of frames) {
    if (f.luma < dark) armed = true;
    else if (f.luma > bright && armed) {
      onsets.push(f.time);
      armed = false;
    }
  }
  return onsets;
}

/** Times at which sound starts after at least `quietSeconds` below the threshold. */
export function beepOnsets(samples: ArrayLike<number>, rate: number, quietSeconds = 0.5): number[] {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const threshold = Math.max(0.002, peak * 0.3);
  const need = Math.round(quietSeconds * rate);
  const onsets: number[] = [];
  let quiet = 0;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) < threshold) {
      quiet++;
      continue;
    }
    if (quiet >= need) onsets.push(i / rate);
    quiet = 0;
  }
  return onsets;
}

/** For each flash, the nearest beep within `window`. Positive milliseconds: the audio is late. */
export function matchOffsets(flashes: readonly number[], beeps: readonly number[], window = 0.5): { at: number; ms: number }[] {
  const out: { at: number; ms: number }[] = [];
  for (const flash of flashes) {
    let best: number | null = null;
    for (const beep of beeps) {
      if (Math.abs(beep - flash) <= window && (best === null || Math.abs(beep - flash) < Math.abs(best - flash))) best = beep;
    }
    if (best !== null) out.push({ at: flash, ms: (best - flash) * 1000 });
  }
  return out;
}

export function median(values: readonly number[]): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Least-squares slope of offset against time, in ms per hour; NaN with fewer than two times. */
export function driftPerHour(points: readonly { seconds: number; ms: number }[]): number {
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.seconds, 0) / n;
  const my = points.reduce((s, p) => s + p.ms, 0) / n;
  let top = 0;
  let bottom = 0;
  for (const p of points) {
    top += (p.seconds - mx) * (p.ms - my);
    bottom += (p.seconds - mx) ** 2;
  }
  return bottom > 0 ? (top / bottom) * 3600 : NaN;
}

export interface ToneReport {
  /** Seconds between the first and last audible sample. */
  seconds: number;
  /** Times of 10 ms windows that lost more than half the level. */
  dropouts: number[];
  /** Times where the waveform jumps in a way a sine cannot. */
  clicks: number[];
}

/** Checks a recording of a steady sine of `frequency` Hz. The first and last 100 ms are ignored. */
export function toneProblems(samples: ArrayLike<number>, rate: number, frequency: number): ToneReport {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const audible = (i: number) => Math.abs(samples[i]) > peak * 0.3;
  let first = 0;
  let last = samples.length - 1;
  while (first < samples.length && !audible(first)) first++;
  while (last > first && !audible(last)) last--;
  const from = first + Math.round(rate * 0.1);
  const to = last - Math.round(rate * 0.1);
  const report: ToneReport = { seconds: peak > 0 ? (last - first) / rate : 0, dropouts: [], clicks: [] };
  if (peak === 0 || to - from < rate / 10) return report;

  const size = Math.round(rate * 0.01);
  const levels: number[] = [];
  for (let i = from; i + size <= to; i += size) {
    let sum = 0;
    for (let k = i; k < i + size; k++) sum += samples[k] * samples[k];
    levels.push(Math.sqrt(sum / size));
  }
  const level = median(levels);
  levels.forEach((l, i) => {
    if (l < level * 0.5) report.dropouts.push((from + i * size) / rate);
  });

  // x[n] - 2 cos(w) x[n-1] + x[n-2] is zero for a pure sine of angular frequency w.
  const k = 2 * Math.cos((2 * Math.PI * frequency) / rate);
  const residual: number[] = [];
  for (let i = from; i < to; i++) residual.push(Math.abs(samples[i] - k * samples[i - 1] + samples[i - 2]));
  const amplitude = level * Math.SQRT2;
  // Codec noise sets the floor; a jump has to stand well clear of it.
  const limit = Math.max(amplitude * 0.08, median(residual) * 12);
  let quietUntil = 0;
  residual.forEach((r, i) => {
    if (r > limit && i >= quietUntil) {
      report.clicks.push((from + i) / rate);
      quietUntil = i + size;
    }
  });
  return report;
}
