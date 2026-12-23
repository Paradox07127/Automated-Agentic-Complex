/** Smallest 1/2/5 × 10^k step that puts at most `maxTicks` ticks on a span. */
function niceStep(span: number, maxTicks: number): number {
  let k = Math.floor(Math.log10(span / maxTicks)) - 1;
  for (;;) {
    for (const m of [1, 2, 5]) {
      const step = m * 10 ** k;
      if (Math.floor(span / step + 1e-9) + 1 <= maxTicks) return step;
    }
    k += 1;
  }
}

/** Ticks at multiples of a nice step inside `[min, max]` (at most `maxTicks`). */
export function niceTicks(min: number, max: number, maxTicks: number): number[] {
  const step = niceStep(max - min, maxTicks);
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  const out: number[] = [];
  for (let t = Math.ceil(min / step - 1e-9) * step; t <= max + step * 1e-9; t += step) out.push(Number(t.toFixed(digits)));
  return out;
}

/** SVG path through the points; null values break the line, and a value alone between breaks is a zero-length dot (needs a round or square linecap). */
export function linePath(values: ReadonlyArray<number | null>, x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
    if (!pen && values[i + 1] == null) d += 'h0';
    pen = true;
  });
  return d;
}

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
}

/** Ruler ticks for `px` pixels: hours with 15-minute shorts, densifying to 15/5, 5/1 and 1-minute/10-second steps as the view zooms in. */
export function rulerTicks(t0: number, t1: number, px: number): Ruler {
  const ppm = Math.max(1e-6, px / ((t1 - t0) / 60e3));
  const [lg, sh] = ppm < 4 ? [60, 15] : ppm < 16 ? [15, 5] : ppm < 60 ? [5, 1] : [1, 1 / 6];
  const longs = align(t0, t1, lg * 60e3);
  const z = tzo(t0);
  const shorts = sh * ppm >= 5 ? align(t0, t1, sh * 60e3).filter((t) => Math.round(t - z) % (lg * 60e3) !== 0) : [];
  const every = [1, 2, 3, 4, 6, 12, 24].find((k) => k * lg * ppm >= 52) ?? 24;
  return { longs, shorts, lab: (t) => Math.round((t - z) / (lg * 60e3)) % every === 0 };
}
