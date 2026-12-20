import type { InlineSpace, PageTypography } from '../../../../../protocol/ui-bridge/annotations.mts';

// Local measurements only. No recognition of the characters, model request, or bitmap in the UI bridge.
type Row = { x: number; y: number; width: number; height: number; peak: number; next: number };
type Column = { style: Pick<PageTypography, 'family' | 'weight' | 'ink'>; space: InlineSpace };

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return (values[mid] + values[values.length - 1 - mid]) / 2;
}

/** A fixed cell pitch leaves periodic gaps, even for punctuation and short identifiers. Measure the
 * fundamental in the column sums across several runs. Short words alone are weak evidence. */
function cellPitch(rows: Row[], mask: Uint8Array, stride: number, height: number) {
  const profiles = rows.filter(r => r.width >= 8 * height).slice(0, 3).map(row => {
    const sums = new Float32Array(Math.min(row.width, 384));
    for (let y = row.y; y < row.y + row.height; y++) {
      for (let i = 0; i < sums.length; i++) sums[i] += mask[y * stride + row.x + i];
    }
    // Opposing stems can cancel the fundamental of the ink sum. Also examine the rhythm
    // of occupied columns, where a thin crossbar counts as much as a vertical stroke.
    const occupied = sums.map(value => value >= row.peak * 0.9 ? 1 : 0);
    return { sums, occupied };
  });
  if (!profiles.length) return 0;
  let best = 0, pitch = 0;
  for (let i = 0; i <= 64; i++) {
    const period = height * (0.46 + i * 0.00625);
    if (period < 4) continue;
    const cos = Math.cos(2 * Math.PI / period), sin = Math.sin(2 * Math.PI / period);
    let signal = 0, ink = 0, bars = 0, columns = 0;
    for (const { sums, occupied } of profiles) {
      let real = 0, imag = 0, barReal = 0, barImag = 0;
      for (let j = 0; j < sums.length; j++) {
        ink += sums[j];
        columns += occupied[j];
        const x = real * cos - imag * sin;
        imag = real * sin + imag * cos;
        real = x + sums[j];
        const u = barReal * cos - barImag * sin;
        barImag = barReal * sin + barImag * cos;
        barReal = u + occupied[j];
      }
      signal += Math.hypot(real, imag);
      bars += Math.hypot(barReal, barImag);
    }
    const score = Math.max(signal / ink, 0.75 * bars / Math.max(1, columns));
    if (score > best) { best = score; pitch = period; }
  }
  return best >= (profiles.length > 1 ? 0.2 : 0.3) ? pitch : 0;
}

/** A serif flares at the foot of a vertical stem. Compare the end to the shaft, normalizing for
 * antialiasing and the local contrast. Stroke thickness relative to glyph height estimates weight. */
function stems(rows: Row[], mask: Uint8Array, stride: number) {
  const widths: number[] = [];
  let flared = 0;
  for (const r of rows) {
    const span = Math.max(2, Math.round(r.height * 0.16));
    for (let x = r.x; x < r.x + r.width; x++) {
      if (x < span || x >= stride - span) continue;
      let first = -1, last = 0, count = 0;
      for (let y = r.y; y < r.y + r.height; y++) {
        if (mask[y * stride + x] < r.peak * 0.48) continue;
        if (first === -1) first = y;
        last = y;
        count++;
      }
      if (count < r.height * 0.53 || last - first > count) continue;
      const width = (y: number) => {
        let coverage = 0;
        for (let dx = -span; dx <= span; dx++) coverage += mask[y * stride + x + dx] / r.peak;
        return coverage;
      };
      const shaft = width(Math.floor(first + count * 0.6));
      widths.push(shaft);
      if (width(last) > shaft + Math.max(0.9, r.height * 0.065)) flared++;
    }
  }
  return { count: widths.length, serif: flared >= widths.length * 0.46, stroke: median(widths) };
}

/** Detect nearby baselines and split wide gaps between columns. Rules, large solid blocks and noise
 * cannot vote on the typeface. The anchor's horizontal band bounds the search to the same panel. */
export function textColumn(pixels: Uint8Array, width: number, height: number, x: number, y: number,
  paper: string): Column | null {
  if (pixels.length !== width * height * 4) return null;
  const rgb = parseInt(paper.slice(1), 16);
  const r = rgb >> 16, g = (rgb >> 8) & 255, b = rgb & 255;
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    const p = i * 4;
    mask[i] = Math.max(Math.abs(pixels[p] - b), Math.abs(pixels[p + 1] - g), Math.abs(pixels[p + 2] - r));
  }
  const ax = Math.floor(x), ay = Math.floor(y);
  const clear = (i: number) => {
    for (let j = ay; j < Math.min(height, ay + 7); j++) if (mask[j * width + i] > 22) return false;
    return true;
  };
  let left = ax, right = ax;
  while (left > 0 && clear(left - 1)) left--;
  while (right < width && clear(right)) right++;
  if (right - left < 80) return null;
  const rows: Row[] = [];
  let start = -1;
  for (let j = 0; j <= height; j++) {
    let n = 0;
    if (j < height) for (let i = left; i < right; i++) if (mask[j * width + i] > 48) n++;
    if (n > 1) {
      if (start === -1) start = j;
      continue;
    }
    if (start < 0) continue;
    const h = j - start, top = start;
    start = -1;
    if (h < 6 || h > 54 || !top || j === height) continue;
    // A gap wider than a word space splits columns; the row is the run under the anchor, else the nearest.
    const runs: { first: number; last: number; peak: number; area: number }[] = [];
    for (let i = left; i < right; i++) {
      let max = 0, area = 0;
      for (let k = top; k < j; k++) {
        const d = mask[k * width + i];
        max = Math.max(max, d);
        if (d > 48) area++;
      }
      if (max <= 48) continue;
      let run = runs[runs.length - 1];
      if (!run || i - run.last > h * 1.25) runs.push(run = { first: i, last: i, peak: 0, area: 0 });
      run.last = i;
      run.peak = Math.max(run.peak, max);
      run.area += area;
    }
    const off = (run: typeof runs[number]) => Math.max(0, run.first - ax, ax - run.last);
    const at = runs.reduce((best, run, k) => off(run) < off(runs[best]) ? k : best, 0);
    const run = runs[at];
    const w = run ? run.last - run.first + 1 : 0;
    if (run && w > h * 1.8 && run.area < w * h * 0.68 && run.peak >= 78) {
      rows.push({ x: run.first, y: top, width: w, height: h, peak: run.peak, next: runs[at + 1]?.first ?? right });
    }
  }
  const center = (row: Row) => row.y + row.height / 2;
  rows.sort((a, b) => Math.abs(center(a) - y) - Math.abs(center(b) - y));
  const near = rows[0];
  if (!near || Math.abs(center(near) - y) > near.height * 9) return null;
  right = near.next;
  const related = rows.filter(row => (center(row) < y) === (center(near) < y) &&
    Math.max(row.height, near.height) <= Math.min(row.height, near.height) * 1.4 && Math.abs(row.x - near.x) < near.height * 6).slice(0, 6);
  const glyph = median(related.map(row => row.height));
  const stem = stems(related, mask, width);
  if (stem.count < 4) return null;
  const pitch = cellPitch(related, mask, width, glyph);
  const family = pitch ? 'mono' : stem.serif ? 'serif' : 'sans';
  // Long mixed runs usually include both ascenders and descenders. Short labels occupy less
  // of the em. For fixed-width Latin text, cell advance is more stable than the glyph bounds.
  const em = median(related.map(row => row.width)) < glyph * 5 ? glyph / 0.92 : glyph;
  const size = Math.round(pitch ? pitch / 0.602 : em);
  const thickness = stem.stroke / size;
  const weight = thickness >= 0.155 ? 700 : thickness >= 0.14 ? 600 : thickness >= 0.13 ? 500 : 400;
  const gaps = related.slice(1).map((row, i) => Math.abs(center(row) - center(related[i])))
    .filter(gap => gap >= size && gap <= size * 2.15);
  // Padded table cells have a row pitch, not a paragraph line height.
  const lineHeight = Math.round(gaps.length ? median(gaps) : size * 1.5);
  // Chroma subsampling spreads a narrow stroke's color into the adjacent background. Estimate hue
  // over the entire run and intensity from its darkest (or lightest) pixels.
  const tint = [0, 0, 0];
  for (let j = near.y; j < near.y + near.height; j++) {
    for (let i = near.x; i < near.x + near.width; i++) {
      const pos = j * width + i;
      if (mask[pos] <= 10) continue;
      tint[0] += pixels[pos * 4 + 2] - r;
      tint[1] += pixels[pos * 4 + 1] - g;
      tint[2] += pixels[pos * 4] - b;
    }
  }
  const gain = near.peak * 0.92 / Math.max(1, ...tint.map(Math.abs));
  const ink = '#' + [r, g, b].map((channel, i) => Math.min(255, Math.max(0,
    Math.round(channel + tint[i] * gain))).toString(16).padStart(2, '0')).join('');
  const common = Math.round(median(related.map(row => row.x)));
  const margin = Math.abs(common - near.x) <= 2 ? near.x : common;
  const aligned = Math.abs(margin - x) <= size * 12 && margin < right - size * 4;
  const from = aligned ? margin : ax;
  const end = right - (aligned ? Math.min(margin - left, size * 2) : 3);
  if (end - from < 4 * size) return null;
  const free = (j: number) => {
    for (let i = from; i < end; i++) if (mask[j * width + i] > 22) return false;
    return true;
  };
  let top = ay, bottom = ay;
  while (top > 0 && free(top - 1)) top--;
  while (bottom < height && free(bottom)) bottom++;
  const pad = Math.max(2, Math.round(size / 4));
  if (bottom - top < lineHeight + 2 * pad) return null;
  const baseline = center(near) - lineHeight / 2;
  const snapped = gaps.length ? baseline + Math.round((y - baseline) / lineHeight) * lineHeight : y;
  const at = Math.max(top + pad, Math.min(Math.round(snapped), bottom - lineHeight - pad));
  return { style: { family, weight, ink },
    space: { x: from, y: at, width: end - from, height: bottom - pad - at, above: at - top - pad, size, lineHeight } };
}
