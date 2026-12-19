// Measure one series of separated, solid, vertical bars on an explicitly requested masked
// picture. No title, cropped pixels or color values leave this process. Ambiguity returns [].
import type { Rect } from '../../common/attention.ts';

interface Run { left: number; right: number; top: number; bottom: number }

export function measureBars(pixels: Buffer | null, width: number, height: number): Rect[] {
  if (!pixels || width < 32 || height < 20 || width > 2560 || height > 2560 ||
      pixels.length !== width * height * 4) return [];
  const shapes: Run[] = [];
  let previous: Run[] = [];
  // Chroma ignores grey page backgrounds and text. Allow for JPEG boundaries but
  // never bridge a gap in a column or repair a missing bar by extrapolation.
  for (let x = 0; x < width; x++) {
    const active: Run[] = [];
    let top = -1;
    for (let y = 0, offset = x * 4; y <= height; y++, offset += width * 4) {
      if (y < height) {
        const b = pixels[offset], g = pixels[offset + 1], r = pixels[offset + 2];
        if (Math.max(b, g, r) - Math.min(b, g, r) >= 24) {
          if (top === -1) top = y;
          continue;
        }
      }
      if (top < 0) continue;
      if (y - top >= 10) {
        const start = top;
        let run = previous.find(a => Math.abs(a.top - start) <= 2 && Math.abs(a.bottom - y) <= 2);
        if (!run) {
          if (shapes.length >= 4096) return [];
          run = { left: x, right: x, top, bottom: y };
          shapes.push(run);
        }
        run.right = x + 1;
        active.push(run);
      }
      top = -1;
    }
    previous = active;
  }
  // A bar cut by an edge has no measurable height or width, but it still belongs to its series.
  const byBase: Run[][] = [], clipped: Run[] = [];
  for (const run of shapes) {
    if (run.top === 0 || run.bottom === height || run.left === 0 || run.right === width) {
      clipped.push(run);
      continue;
    }
    if (run.right - run.left < 6) continue;
    let group = byBase.find(row => Math.abs(row[0].bottom - run.bottom) <= 3);
    if (!group) byBase.push(group = []);
    group.push(run);
  }
  const series = byBase.filter(bars => {
    if (bars.length < 4) return false;
    const pitch = (bars[bars.length - 1].left - bars[0].left) / (bars.length - 1);
    const size = bars.reduce((n, a) => n + a.right - a.left, 0) / bars.length;
    return pitch > size + 1 && pitch <= 3 * size &&
      bars.every((a, i) => Math.abs(a.right - a.left - size) <= Math.max(3, size * .15) &&
        Math.abs(a.left - bars[0].left - pitch * i) <= Math.max(3, pitch * .09));
  });
  if (series.length !== 1) return [];
  const bars = series[0], first = bars[0], last = bars[bars.length - 1];
  const pitch = (last.left - first.left) / (bars.length - 1), slack = Math.max(3, pitch * .09);
  if (clipped.some(a => Math.abs(a.bottom - first.bottom) <= 3 ||
      Math.abs(a.left - last.left - pitch) <= slack || Math.abs(a.right - first.right + pitch) <= slack)) return [];
  const [best, second] = [...bars].sort((a, b) => a.top - b.top);
  if (second.top - best.top < Math.max(5, (best.bottom - best.top) * .04) ||
      best.bottom - best.top < (best.right - best.left) * 1.25) return [];
  return [
    { x: first.left, y: best.top, width: last.right - first.left, height: Math.max(...bars.map(a => a.bottom)) - best.top },
    { x: best.left, y: best.top, width: best.right - best.left, height: best.bottom - best.top },
  ];
}
