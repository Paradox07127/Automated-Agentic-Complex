/** Three labels fit at 26 px intervals on the 68 px high plot. */
function niceStep(span: number): number {
  const maxTicks = 3;
  let k = Math.floor(Math.log10(span / maxTicks)) - 1;
  for (;;) {
    for (const m of [1, 2, 5]) {
      const step = m * 10 ** k;
      if (Math.floor(span / step + 1e-9) + 1 <= maxTicks) return step;
    }
    k += 1;
  }
}

export function niceTicks(max: number): number[] {
  const step = niceStep(max);
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  const out: number[] = [];
  for (let t = 0; t <= max + step * 1e-9; t += step) out.push(Number(t.toFixed(digits)));
  return out;
}

/** Major and minor tick intervals in minutes, aligned to local time. */
export function rulerTicks(t0: number, t1: number, width: number, narrow: boolean, X: (at: number) => number) {
  // Keep tick density independent of the changing number widths (6 px margins or 34 and 36 px).
  const px = width - (narrow ? 12 : 70);
  const ppm = Math.max(1e-6, px / ((t1 - t0) / 60e3));
  const [lg, sh] = ppm < 4 ? [60, 15] : ppm < 16 ? [15, 5] : ppm < 60 ? [5, 1] : [1, 1 / 6];
  const z = new Date(t0).getTimezoneOffset() * 60e3;
  const align = (step: number) => {
    const out: number[] = [];
    for (let t = Math.ceil((t0 - z) / step) * step + z; t <= t1; t += step) out.push(t);
    return out;
  };
  const longs = align(lg * 60e3);
  const shorts = sh * ppm >= 5 ? align(sh * 60e3).filter((t) => Math.round(t - z) % (lg * 60e3) !== 0) : [];
  // HH:MM:SS takes 48 px in the tabular caption font, plus a 4 px gap.
  const clock = 52;
  const every = [1, 2, 3, 4, 6, 12, 24].find((k) => k * lg * ppm >= clock) ?? 24;
  const labels = longs.filter((t) => Math.round((t - z) / (lg * 60e3)) % every === 0);
  const gap = Math.min(clock, width / labels.length);
  let left = 0;
  const place = (at: number, i: number) => {
    const x = Math.max(left, Math.min(X(at) + 3, width - (labels.length - i) * gap));
    left = x + gap;
    return { at, x };
  };
  return { longs, shorts, labels: labels.map(place) };
}
