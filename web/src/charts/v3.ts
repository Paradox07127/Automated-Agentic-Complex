// Shared helpers of the charts and time tracks: colours, number and time formats, ticks.
import { formatClock } from '../../../protocol/ui-bridge/time.mts';

const INK = ['var(--v3-ink-1)', 'var(--v3-ink-2)', 'var(--v3-ink-3)'] as const;

/** Series take the ink ramp in order. */
export function seriesColors(list: ReadonlyArray<unknown>): string[] {
  return list.map((_, k) => INK[Math.min(k, INK.length - 1)]!);
}

export const cx = (...a: Array<string | false | null | undefined>) => a.filter(Boolean).join(' ');
export const fmtN = (v: number | null | undefined) => (v == null ? '—' : Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(2));
/** Chinese SVG text is set at 12 px, numbers at 11 px. */
export const isZh = (s: unknown) => /[^\x00-\x7F]/.test(String(s));

const tzo = (t: number) => new Date(t).getTimezoneOffset() * 60e3;

/** Times in `[t0, t1]` on multiples of `step`, aligned to local time. */
function align(t0: number, t1: number, step: number): number[] {
  const z = tzo(t0);
  const out: number[] = [];
  for (let t = Math.ceil((t0 - z) / step) * step + z; t <= t1; t += step) out.push(t);
  return out;
}

interface Ruler {
  longs: number[];
  shorts: number[];
  /** Long ticks that get a label: only those far enough apart. */
  lab: (t: number) => boolean;
  fmt: (t: number) => string;
}

/** Ruler ticks for `px` pixels: hours with 15-minute shorts, densifying to 15/5, 5/1 and 1-minute/10-second steps as the view zooms in. */
export function rulerTicks(t0: number, t1: number, px: number): Ruler {
  const ppm = Math.max(1e-6, px / ((t1 - t0) / 60e3));
  const [lg, sh] = ppm < 4 ? [60, 15] : ppm < 16 ? [15, 5] : ppm < 60 ? [5, 1] : [1, 1 / 6];
  const longs = align(t0, t1, lg * 60e3);
  const z = tzo(t0);
  const shorts = sh * ppm >= 5 ? align(t0, t1, sh * 60e3).filter((t) => Math.round(t - z) % (lg * 60e3) !== 0) : [];
  const every = [1, 2, 3, 4, 6, 12, 24].find((k) => k * lg * ppm >= 52) ?? 24;
  return { longs, shorts, lab: (t) => Math.round((t - z) / (lg * 60e3)) % every === 0, fmt: sh < 1 ? (t) => formatClock(t, { seconds: true }) : formatClock };
}
