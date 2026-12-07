// Pure scale, tick and threshold helpers shared by the charts.
import i18next from '../i18n';

export const MAX_TICKS = 6;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Share of `value` in `[0, max]`, clamped to 0..1; 0 when max is not positive. */
export function fraction(value: number, max: number): number {
  return max > 0 && Number.isFinite(value) ? clamp(value / max, 0, 1) : 0;
}

/** Smallest 1/2/5 × 10^k step that puts at most `maxTicks` ticks on a span. */
function niceStep(span: number, maxTicks = MAX_TICKS): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  let k = Math.floor(Math.log10(span / maxTicks)) - 1;
  for (;;) {
    for (const m of [1, 2, 5]) {
      const step = m * 10 ** k;
      if (Math.floor(span / step + 1e-9) + 1 <= maxTicks) return step;
    }
    k += 1;
  }
}

function roundTo(v: number, step: number): number {
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  return Number(v.toFixed(Math.min(digits, 12)));
}

/** Ticks at multiples of a nice step inside `[min, max]` (at most `maxTicks`). */
export function niceTicks(min: number, max: number, maxTicks = MAX_TICKS): number[] {
  if (!(max > min)) return [min];
  const step = niceStep(max - min, maxTicks);
  const out: number[] = [];
  for (let t = Math.ceil(min / step - 1e-9) * step; t <= max + step * 1e-9; t += step) out.push(roundTo(t, step));
  return out.slice(0, maxTicks);
}

export type UsageLevel = 'ok' | 'high' | 'over';

/** Threshold colour of a usage meter: < 70 % ok, 70–90 % high (▲), ≥ 90 % over (■). */
export function usageLevel(value: number, max: number): UsageLevel {
  const p = max > 0 ? value / max : 0;
  return p >= 0.9 ? 'over' : p >= 0.7 ? 'high' : 'ok';
}

/** Words for a usage meter: the ≥ 90 % band says 接近上限 while still within the limit, 超限 only above it. */
export function usageText(value: number, max: number): string {
  const level = usageLevel(value, max);
  if (level === 'over') return i18next.t(max > 0 && value > max ? 'charts:usage.over' : 'charts:usage.near');
  return i18next.t(level === 'high' ? 'charts:usage.high' : 'charts:usage.ok');
}

/** SVG path through the points; null values break the line, and a value alone between breaks is a zero-length dot (needs a round or square linecap). `step` holds each value until the next point. */
export function linePath(values: ReadonlyArray<number | null>, x: (i: number) => number, y: (v: number) => number, step = false): string {
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    if (pen && step) d += `H${x(i).toFixed(1)}V${y(v).toFixed(1)}`;
    else d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
    if (!pen && values[i + 1] == null) d += 'h0';
    pen = true;
  });
  return d;
}
