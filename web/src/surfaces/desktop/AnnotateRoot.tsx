import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { AnnotateOverlayState, Rect } from '../../bridge/protocol';
import { bridgeFailure, failureText } from '../../domain/errorText';
import { IconBtn } from '../../ui';
import { HudBrief } from '../../ui/game';
import { fxCalm } from '../../ui/fx/motion';
import { srgbLinear } from './cards/cardRainbow';
import { useOwnSize } from './hooks/useOwnSize';
import { useRegions } from './hooks/useRegions';
import { type BrushLine, type InkDrop, inkReach, inkRendererNow, useInkRenderer } from './inkBrush';
import type { PageAnnotation } from '../../../../protocol/ui-bridge/annotations.mts';
import styles from './AnnotateRoot.module.css';

/** Room between a ring and what it circles. */
const RING_PAD = 6;
/** Room between an arrow's tip and the rect. */
const ARROW_GAP = 4;
const ARROW_HEAD = 12;
const ARROW_ANGLE = (28 * Math.PI) / 180;
const POINTER_R = 6;
const LABEL_GAP = 8;
/** How far past its rect the pointer still counts as over an annotation. */
const HOVER_PAD = 16;
/** Half the round close button. */
const CLOSE_HALF = 12;

type Point = { x: number; y: number };

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
const center = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

/** The arrow from `from` to the edge of `r` facing it, with its head; from inside `r` it ends at the centre. */
function arrowPath(from: Point, r: Rect): string {
  const c = center(r), dx = from.x - c.x, dy = from.y - c.y, len = Math.hypot(dx, dy);
  if (len === 0) return `M ${c.x} ${c.y}`;
  const ux = dx / len, uy = dy / len;
  const t = Math.min(dx ? r.width / 2 / Math.abs(dx) : Infinity, dy ? r.height / 2 / Math.abs(dy) : Infinity);
  const tip = t >= 1 ? c : { x: c.x + dx * t + ux * ARROW_GAP, y: c.y + dy * t + uy * ARROW_GAP };
  const head = (a: number) => {
    const cos = Math.cos(a), sin = Math.sin(a);
    return `${tip.x + (ux * cos - uy * sin) * ARROW_HEAD} ${tip.y + (ux * sin + uy * cos) * ARROW_HEAD}`;
  };
  return `M ${from.x} ${from.y} L ${tip.x} ${tip.y} M ${head(ARROW_ANGLE)} L ${tip.x} ${tip.y} L ${head(-ARROW_ANGLE)}`;
}

/** Beside `r` on the first side where a `w`×`h` label stays in the page (right, left, below, above), kept inside it. */
function labelPosition(r: Rect, w: number, h: number) {
  const vw = window.innerWidth, vh = window.innerHeight;
  const midX = r.x + r.width / 2 - w / 2, midY = r.y + r.height / 2 - h / 2;
  // At screen corners slide along the available side before considering a position over the target.
  const top = clamp(midY, 0, vh - h), left = clamp(midX, 0, vw - w);
  const sides = [
    { left: r.x + r.width + LABEL_GAP, top },
    { left: r.x - LABEL_GAP - w, top },
    { left, top: r.y + r.height + LABEL_GAP },
    { left, top: r.y - LABEL_GAP - h },
  ];
  const p = sides.find((s) => s.left >= 0 && s.top >= 0 && s.left + w <= vw && s.top + h <= vh) ?? sides[0]!;
  return { left: clamp(p.left, 0, vw - w), top: clamp(p.top, 0, vh - h) };
}

const within = (r: Rect, p: Point, pad: number) =>
  p.x >= r.x - pad && p.y >= r.y - pad && p.x <= r.x + r.width + pad && p.y <= r.y + r.height + pad;

/** Room between a control and the ink strokes around it. */
const INK_PAD = 8;

type Rand = () => number;

/** A random sequence fixed by `id`: the same id draws the same strokes. */
function seeded(id: string): Rand {
  let h = 2166136261;
  for (const ch of id) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  let s = h >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A smooth wobble in [-1, 1]. */
function wave(rand: Rand) {
  const [a, b, c] = [rand(), rand(), rand()].map((v) => v * 2 * Math.PI);
  return (s: number) => 0.5 * Math.sin(s + a!) + 0.3 * Math.sin(2.3 * s + b!) + 0.2 * Math.sin(5.1 * s + c!);
}

const smooth = (lo: number, hi: number, v: number) => {
  const t = clamp((v - lo) / (hi - lo), 0, 1);
  return t * t * (3 - 2 * t);
};
const num = (v: number) => String(Math.round(v * 10) / 10);
const poly = (ps: Point[], close: boolean) => `M ${ps.map((p) => `${num(p.x)} ${num(p.y)}`).join(' L ')}${close ? ' Z' : ''}`;
/** The widest a brush gets on `r`. */
const inkWidth = (r: Rect) => clamp(3.5 + 0.012 * (r.width + r.height), 4, 7);

/** How far from `r`'s centre along (ux, uy) a point is `d` from `r`. */
function reach(r: Rect, ux: number, uy: number, d: number): number {
  const hw = r.width / 2, hh = r.height / 2, ax = Math.abs(ux), ay = Math.abs(uy);
  if (ax > 1e-9 && ((hw + d) / ax) * ay <= hh) return (hw + d) / ax;
  if (ay > 1e-9 && ((hh + d) / ay) * ax <= hw) return (hh + d) / ay;
  const k = ax * hw + ay * hh;
  return k + Math.sqrt(Math.max(0, k * k - hw * hw - hh * hh + d * d));
}

/** `line` with each point nearer than `d` to `r` pushed straight out to `d`. */
function keepOff(line: Point[], r: Rect, d: number): Point[] {
  return line.map((p) => {
    const q = { x: clamp(p.x, r.x, r.x + r.width), y: clamp(p.y, r.y, r.y + r.height) };
    const dx = p.x - q.x, dy = p.y - q.y, l = Math.hypot(dx, dy);
    return l >= d || l === 0 ? p : { x: q.x + (dx / l) * d, y: q.y + (dy / l) * d };
  });
}

function normals(line: Point[]): Point[] {
  return line.map((_, i) => {
    const a = line[Math.max(0, i - 1)]!, b = line[Math.min(line.length - 1, i + 1)]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: -(b.y - a.y) / l, y: (b.x - a.x) / l };
  });
}

/** The outline of a brush along `line`, `w[i]` wide at point i, round at both ends. */
function ribbon(line: Point[], w: number[]): string {
  const n = normals(line), last = line.length - 1;
  const side = (s: number) => line.map((p, i) => ({ x: p.x + (s * n[i]!.x * w[i]!) / 2, y: p.y + (s * n[i]!.y * w[i]!) / 2 }));
  // From the left side round to the right, ahead of the end (dir 1) or behind the start (dir -1).
  const cap = (i: number, dir: number) => (dir > 0 ? [1, 2, 3] : [3, 2, 1]).map((k) => {
    const a = (k * Math.PI) / 4, h = w[i]! / 2, m = n[i]!;
    return { x: line[i]!.x + h * (Math.cos(a) * m.x + dir * Math.sin(a) * m.y), y: line[i]!.y + h * (Math.cos(a) * m.y - dir * Math.sin(a) * m.x) };
  });
  return poly([...side(1), ...cap(last, 1), ...side(-1).reverse(), ...cap(0, -1)], true);
}

/** `w` as a brush held at 45 degrees lays it along `line`: broad across its tip, thin along it. */
function nib(line: Point[], w: number[]): number[] {
  return normals(line).map((n, i) => w[i]! * (0.7 + 0.45 * Math.abs(n.x * Math.SQRT1_2 + n.y * Math.SQRT1_2)));
}

/** One brush stroke: its filled outlines (`o` their opacity), and the centre line it draws in along, `band` wide, over the
 *  part [at, at + span] of the draw time. */
interface Stroke {
  fills: { d: string; o: number }[];
  line: Point[];
  band: number;
  at: number;
  span: number;
  /** The whole brush pass this stroke starts, for the textured brush; on the first stroke of each pass only. */
  tex?: BrushLine;
}

/** A stroke along `line`, `w[i]` wide at point i, under a faint bleed of its ink. From the fraction `dry` of its points on the
 *  brush runs dry: the ink thins out into streaks with the paper between them. */
function brush(line: Point[], w: number[], dry: number, rand: Rand, at = 0, span = 1): Stroke[] {
  const last = line.length - 1, wide = Math.max(...w);
  if (dry >= 1) {
    const fills = [{ d: ribbon(line, w.map((v) => v * 1.3 + 0.6)), o: 0.16 }, { d: ribbon(line, w), o: 1 }];
    return [{ fills, line, band: wide * 1.6 + 4, at, span, tex: { line, w, dry: 1, at, span } }];
  }
  const i0 = Math.round(dry * last), i1 = Math.min(last, Math.round((dry + 0.06) * last));
  const thinning = w.slice(0, i1 + 1).map((v, i) => v * (1 - 0.85 * smooth(dry, dry + 0.06, i / last)));
  const [body] = brush(line.slice(0, i1 + 1), thinning, 1, rand, at, (span * i1) / last);
  const n = normals(line), k = wide > 5 ? 4 : 3, full = Math.floor(rand() * k), streaks: Stroke['fills'] = [];
  for (let j = 0; j < k; j++) {
    const o = ((j + 0.5) / k - 0.5) * 0.85 + (rand() - 0.5) * 0.1, sw = 0.2 + rand() * 0.14;
    const end = Math.min(last, i0 + Math.max(3, Math.round((last - i0) * (j === full ? 1 : 0.55 + rand() * 0.45))));
    const cut = rand() < 0.5 ? 0.35 + rand() * 0.3 : 0;
    for (const [s0, s1] of cut ? [[0, cut], [cut + 0.1, 1]] : [[0, 1]]) {
      const from = i0 + Math.round(s0! * (end - i0)), to = Math.max(from + 1, i0 + Math.round(s1! * (end - i0)));
      const idx = Array.from({ length: to - from + 1 }, (_, i) => from + i);
      const s = (i: number) => (i - i0) / (end - i0);
      const pts = idx.map((i) => ({ x: line[i]!.x + n[i]!.x * o * w[i]! * (1 + 0.4 * s(i)), y: line[i]!.y + n[i]!.y * o * w[i]! * (1 + 0.4 * s(i)) }));
      streaks.push({ d: ribbon(pts, idx.map((i) => w[i]! * sw * Math.pow(1 - s(i), 0.7) + 0.15)), o: 0.9 });
    }
  }
  const tail = { fills: streaks, line: line.slice(Math.max(0, i0 - 2)), band: wide * 2 + 4, at: at + (span * i0) / last, span: (span * (last - i0)) / last };
  return [{ ...body!, tex: { line, w, dry, at, span } }, tail];
}

/** One hand-drawn loop round `r`, from its upper left, clockwise and a little past its start, which it passes outside, never
 *  nearer than `clear` to `r`. A box's is a superellipse just round `r`, a slightly tilted one on a squarish `r`; a ring's an
 *  oval whose axes enclose the control's padded corners. */
function loop(r: Rect, rand: Rand, ring: boolean, w: number, past: number): Stroke[] {
  const c = center(r);
  // A broad ellipse over a short line can sweep through the previous row.
  // Round the circumscribed corners without spending a diagonal margin above the text.
  const clear = ring ? w * 0.94 + 1 : INK_PAD + w * 0.9;
  const A = r.width / 2 + clear + 1 + rand() * 3, B = r.height / 2 + clear + 1 + rand() * 3;
  const tilt = ((rand() - 0.5) * 0.2 * Math.min(r.width, r.height)) / Math.max(r.width, r.height);
  const outline = (a: number) => {
    const ex = Math.abs(Math.cos(a - tilt)) / A, ey = Math.abs(Math.sin(a - tilt)) / B;
    return 1 / Math.pow(Math.pow(ex, 5) + Math.pow(ey, 5), 1 / 5);
  };
  const start = -2.4 + rand() * 0.5, sweep = 2 * Math.PI + past, wob = wave(rand), drift = wave(rand), swell = wave(rand), grain = wave(rand);
  const steps = Math.round(clamp((Math.PI * (A + B) * sweep) / (2 * Math.PI) / 2.5, 60, 520));
  // Sample the oval by its parameter, not by rays from the centre: a long row
  // otherwise gets just a handful of vertices around each turn.
  const aspect = (A - B) / (A + B), exponent = 2 + Math.abs(aspect);
  const share = 0.5 - 0.24 * aspect;
  // Past a wide row's ends the oval would run far into what lies beside it: no farther out than half its other radius.
  const axis = (v: number, radius: number, weight: number, other: number) =>
    Math.sign(v) * Math.min(radius * Math.pow(v * v / weight, 1 / exponent), radius + other / 2);
  const rx = r.width / 2 + clear, ry = r.height / 2 + clear;
  const line = keepOff(Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps, a = start + sweep * t, ux = Math.cos(a), uy = Math.sin(a);
    if (ring) {
      const flutter = 1.15 * wob(3 * a) + 0.45 * drift(9 * t) + w * 0.4 * smooth(0.75, 1, t);
      return { x: c.x + axis(ux, rx, share, ry) + flutter * ux,
        y: c.y + axis(uy, ry, 1 - share, rx) + flutter * uy };
    }
    const rho = Math.max(outline(a) * (1 + 0.025 * wob(a * 1.3)), reach(r, ux, uy, clear)) + (1 + drift(t * 9)) * 1.2 + w * smooth(0.6, 1, t);
    return { x: c.x + ux * rho, y: c.y + uy * rho };
  }), r, clear);
  const widths = line.map((_, i) => {
    const t = i / steps;
    return w * (0.3 + 0.7 * smooth(0, 0.12, t)) * (0.86 + 0.2 * swell(t * 7) + 0.06 * grain(t * 45));
  });
  return brush(line, nib(line, widths), 0.8, rand);
}

/** One stroke from `from` to just off the side of `r` facing it, pressed at its start and once on the way, and one short
 *  stroke of its head; none from inside `r`. */
function inkArrow(from: Point, r: Rect, rand: Rand, w: number): Stroke[] {
  const c = center(r), dx = from.x - c.x, dy = from.y - c.y, len = Math.hypot(dx, dy), clear = INK_PAD + w * 0.9;
  const ux = dx / len, uy = dy / len, out = len && reach(r, ux, uy, clear);
  if (!len || len <= out + ARROW_HEAD) return [];
  const tip = { x: c.x + ux * out, y: c.y + uy * out }, L = len - out;
  const bow = (rand() - 0.5) * 2 * Math.min(0.05 * L, 10), kink = 0.45 + rand() * 0.15, wob = wave(rand);
  const steps = Math.round(clamp(L / 2.5, 12, 400));
  const shaft = keepOff(Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps, side = bow * Math.sin(Math.PI * t) + 1.2 * Math.exp(-(((t - kink) / 0.05) ** 2));
    return { x: from.x + (tip.x - from.x) * t - uy * side, y: from.y + (tip.y - from.y) * t + ux * side };
  }), r, clear);
  const shaftW = shaft.map((_, i) => {
    const t = i / steps;
    return w * (0.62 + 0.5 * (1 - smooth(0, 0.1, t)) + 0.18 * Math.exp(-(((t - kink) / 0.06) ** 2)) - 0.25 * smooth(0.75, 1, t) + 0.05 * wob(t * 10));
  });
  const H = ARROW_HEAD + 4 + w, spread = ARROW_ANGLE + (rand() - 0.5) * 0.15;
  const wing = (a: number) => ({ x: tip.x + (ux * Math.cos(a) - uy * Math.sin(a)) * H, y: tip.y + (ux * Math.sin(a) + uy * Math.cos(a)) * H });
  const [p, q] = [wing(spread), wing(-spread)];
  const head = keepOff(Array.from({ length: 21 }, (_, i) => {
    const t = i / 20, a = i <= 10 ? p : tip, b = i <= 10 ? tip : q, s = i <= 10 ? t * 2 : t * 2 - 1;
    return { x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s };
  }), r, clear);
  const headW = head.map((_, i) => w * (0.45 + 0.5 * Math.exp(-(((i / 20 - 0.5) / 0.18) ** 2))) * (1 - 0.8 * smooth(0.75, 1, i / 20)));
  return [...brush(shaft, nib(shaft, shaftW), 1, rand, 0, 0.7), ...brush(head, nib(head, headW), 0.75, rand, 0.7, 0.3)];
}

/** A drop of ink just off the side of `r` facing `from` (lower left without one), and a few small splashes off its far side;
 *  `at` its centre and `R` its radius. */
function inkDrop(r: Rect, from: Point | undefined, rand: Rand, w: number, framed: boolean): { paths: string[]; at: Point; R: number } {
  const c = center(r), R = framed ? w * 1.1 + 2 : Math.min(POINTER_R, r.width / 2, r.height / 2);
  const dx = from ? from.x - c.x : -0.6, dy = from ? from.y - c.y : 0.8, l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l;
  // A button's drop sits outside its frame. A standalone pointer marks a precise point,
  // where even a small visual offset can indicate a different chart value.
  const at = framed ? reach(r, ux, uy, INK_PAD + w * 2.4 + 6 + R * 1.25) : 0;
  const p = { x: c.x + ux * at, y: c.y + uy * at };
  const [a, b, d] = [rand(), rand(), rand()].map((v) => v * 2 * Math.PI);
  const blob = (o: Point, s: number, k: number) => poly(Array.from({ length: k }, (_, i) => {
    const t = (i / k) * 2 * Math.PI, m = s * (1 + 0.1 * Math.sin(2 * t + a!) + 0.07 * Math.sin(3 * t + b!) + 0.05 * Math.sin(5 * t + d!));
    return { x: o.x + Math.cos(t) * m, y: o.y + Math.sin(t) * m };
  }), true);
  // Away from `r`: any step within 60 degrees of this goes farther from it.
  const q = { x: clamp(p.x, r.x, r.x + r.width), y: clamp(p.y, r.y, r.y + r.height) };
  const g = framed ? Math.atan2(p.y - q.y, p.x - q.x) : Math.atan2(uy, ux);
  const splashes = Array.from({ length: 3 + Math.floor(rand() * 3) }, () => {
    const t = g + (rand() - 0.5) * 2, s = R * (1.5 + rand() * 1.3);
    return blob({ x: p.x + Math.cos(t) * s, y: p.y + Math.sin(t) * s }, R * (0.12 + rand() * 0.18), 8);
  });
  return { paths: [blob(p, R, 28), ...splashes], at: p, R };
}

/** A short stroke under a `width`×`height` label, from its left. */
function inkUnderline(width: number, height: number, rand: Rand): Stroke[] {
  const len = Math.max(24, width * 0.72), x0 = width * 0.06 + rand() * 4, y0 = height + 5, rise = -1 - rand() * 2, bow = (rand() - 0.5) * 3;
  const line = Array.from({ length: 25 }, (_, i) => ({ x: x0 + (len * i) / 24, y: y0 + (rise * i) / 24 + bow * Math.sin((Math.PI * i) / 24) }));
  return brush(line, nib(line, line.map((_, i) => 4.5 * (0.7 + 0.45 * (1 - smooth(0, 0.15, i / 24))))), 0.7, rand);
}

/** The ink strokes of an annotation of kind box, ring or arrow. */
function inkStrokes(a: PageAnnotation): Stroke[] {
  const rand = seeded(a.id), w = inkWidth(a.rect);
  switch (a.kind) {
    case 'box':
      return loop(a.rect, rand, false, w, 0.5);
    case 'ring':
      return loop(a.rect, rand, true, w, 0.4);
    case 'arrow':
      return a.from ? inkArrow(a.from, a.rect, rand, w) : [];
    default:
      return [];
  }
}

/** Distance along the paper is not linear in time. Slow the nib at sharp turns and
 * accelerate through the long sweeps. The mask and wet tip follow the same clock. */
function BrushPass({ line, band, duration, delay, color, mask, pen }: {
  line: Point[]; band: number; duration: number; delay: number; color: string; mask: string; pen?: boolean;
}) {
  const guide = useRef<SVGPathElement>(null), nib = useRef<SVGPathElement>(null);
  const d = poly(line, false);
  useLayoutEffect(() => {
    const path = guide.current!, tip = nib.current!;
    path.style.strokeDashoffset = '1';
    tip.style.opacity = '0';
    // Integrate distance and turning cost on the actual polyline without synchronous SVG layout.
    const distances = [0], clock = [0];
    let previous = 0;
    for (let i = 1; i < line.length; ++i) {
      const a = line[i - 1]!, b = line[i]!, angle = Math.atan2(b.y - a.y, b.x - a.x);
      const turn = i === 1 ? 0 : 1 - Math.cos(angle - previous);
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      distances.push(distances[i - 1]! + length);
      clock.push(clock[i - 1]! + length + 12 * turn);
      previous = angle;
    }
    const count = line.length - 1, length = distances[count]!;
    if (length <= 0 || duration <= 0) {
      path.style.strokeDashoffset = '0';
      return;
    }
    const start = performance.now() + delay;
    let request = 0, i = 1;
    const paint = (now: number) => {
      const t = clamp((now - start) / duration, 0, 1);
      if (t >= 1) {
        path.style.strokeDashoffset = '0';
        tip.style.opacity = '0';
        return;
      }
      if (t > 0) {
        const target = clock[count]! * (pen ? t : t * (0.38 + 0.62 * t * (3 - 2 * t)));
        while (i < count && clock[i]! < target) ++i;
        const part = (target - clock[i - 1]!) / Math.max(1e-6, clock[i]! - clock[i - 1]!);
        const distance = (distances[i - 1]! * (1 - part) + distances[i]! * part) / length;
        const a = line[i - 1]!, b = line[i]!;
        const point = { x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part };
        const pressure = smooth(0, 0.13, t) * (1 - smooth(0.78, 1, t));
        const radius = Math.min(5, band * 0.23) * (0.3 + pressure * 0.7);
        path.style.strokeDashoffset = String(1 - distance);
        tip.setAttribute('transform', `translate(${point.x} ${point.y}) rotate(-42) scale(${radius})`);
        tip.style.opacity = String(pressure);
      }
      request = requestAnimationFrame(paint);
    };
    request = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(request);
  }, [d, band, duration, delay, pen]);
  const xs = line.map(p => p.x), ys = line.map(p => p.y);
  const x = Math.min(...xs) - band, y = Math.min(...ys) - band;
  return <>
    <mask id={mask} maskUnits="userSpaceOnUse" x={x} y={y} width={Math.max(...xs) + band - x} height={Math.max(...ys) + band - y}>
      <path ref={guide} className={styles.reveal} strokeDasharray="1" strokeDashoffset="1"
        pathLength={1} strokeWidth={band} d={d} />
    </mask>
    <path ref={nib} d="M -1.45 0 Q -0.2 -1.1 1.3 -0.14 Q 0.35 1.14 -1.45 0" fill={color} opacity={0} />
  </>;
}

/** `strokes` (and `drops`) in `color`, each drawn in along its line over its part of `drawMs`; at once when calm. With the
 *  game's brush art and a hex color they are drawn with its textures, else as filled outlines. */
function InkStrokes({ strokes, drops = [], color, drawMs, calm, pen }: {
  strokes: Stroke[]; drops?: InkDrop[]; color: string; drawMs: number; calm: boolean; pen?: boolean;
}) {
  const brush = useInkRenderer();
  if (/^#[0-9a-f]{6}$/i.test(color) && brush !== null) {
    if (brush === undefined) return null;
    return <InkCanvas lines={strokes.flatMap((s) => (s.tex ? [s.tex] : []))} drops={drops} color={color} drawMs={drawMs} calm={calm} pen={pen} />;
  }
  return <InkOutlines strokes={strokes} color={color} drawMs={drawMs} calm={calm} pen={pen} />;
}

/** The textured brush: one canvas over the strokes' box, drawn in frame by frame and then left as it is. */
function InkCanvas({ lines, drops, color, drawMs, calm, pen = false }: {
  lines: BrushLine[]; drops: InkDrop[]; color: string; drawMs: number; calm: boolean; pen?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const pad = inkReach(lines, drops), points = [...lines.flatMap((l) => l.line), ...drops.map((d) => d.c)];
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const box = { x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, width: Math.max(...xs) - Math.min(...xs) + 2 * pad,
    height: Math.max(...ys) - Math.min(...ys) + 2 * pad };
  // Strokes rebuilt on a re-render are the same strokes: only a different shape restarts the draw.
  const shape = `${lines.map((l) => `${poly(l.line, false)}:${l.at}:${l.dry}`).join('|')}#${drops.map((d) => `${d.c.x},${d.c.y},${d.r}`).join('|')}`;
  useLayoutEffect(() => {
    // No canvas for a stroke set with nothing to draw.
    const canvas = ref.current, ctx = canvas?.getContext('2d'), brush = inkRendererNow();
    if (!canvas || !ctx || !brush) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(box.width * scale);
    canvas.height = Math.ceil(box.height * scale);
    const rgb = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16) / 255) as [number, number, number];
    const start = performance.now(), ms = calm ? 0 : drawMs;
    let request = 0;
    const frame = (now: number) => {
      if (brush.paint(ctx, box, lines, drops, rgb, now - start, ms, pen)) request = requestAnimationFrame(frame);
    };
    frame(start);
    return () => cancelAnimationFrame(request);
  }, [shape, color, drawMs, calm, pen]);
  if (points.length === 0) return null;
  return (
    <foreignObject x={box.x} y={box.y} width={box.width} height={box.height} data-brush="textured">
      <canvas ref={ref} style={{ display: 'block', width: box.width, height: box.height }} />
    </foreignObject>
  );
}

function InkOutlines({ strokes, color, drawMs, calm, pen }: { strokes: Stroke[]; color: string; drawMs: number; calm: boolean; pen?: boolean }) {
  const uid = useId().replace(/[^\w-]/g, '');
  return strokes.map((s, i) => {
    const fills = s.fills.map((f, k) => <path key={k} d={f.d} fillOpacity={f.o === 1 ? undefined : f.o} />);
    if (calm) return <g key={i} fill={color}>{fills}</g>;
    const [p, q] = [s.line[0]!, s.line.at(-1)!];
    const [n0, n1] = [normals(s.line.slice(0, 2)), normals(s.line.slice(-2))];
    // Past both ends by half the band, so the round caps show too.
    const ends = [{ x: p.x - (n0[0]!.y * s.band) / 2, y: p.y + (n0[0]!.x * s.band) / 2 }, { x: q.x + (n1[1]!.y * s.band) / 2, y: q.y - (n1[1]!.x * s.band) / 2 }];
    return (
      <g key={i}>
        <BrushPass line={[ends[0]!, ...s.line, ends[1]!]} band={s.band} duration={drawMs * s.span}
          delay={drawMs * s.at} color={color} mask={`ink${uid}-${i}`} pen={pen} />
        <g fill={color} mask={`url(#ink${uid}-${i})`}>{fills}</g>
      </g>
    );
  });
}

function InkShape({ a, color, calm, annotations }: {
  a: PageAnnotation; color: string; calm: boolean; annotations: PageAnnotation[];
}) {
  const r = a.rect;
  // Drawn at the rect's origin and moved there: a window that moves carries its marks without drawing them in again.
  const fx = a.from && a.from.x - r.x, fy = a.from && a.from.y - r.y;
  const local = useMemo(() => ({ ...a, rect: { x: 0, y: 0, width: r.width, height: r.height },
    from: fx === undefined || fy === undefined ? undefined : { x: fx, y: fy } }), [a.id, a.kind, r.width, r.height, fx, fy]);
  const strokes = useMemo(() => inkStrokes(local), [local]);
  const framed = a.kind === 'pointer' && annotations.some(({ kind, rect }) =>
    (kind === 'box' || kind === 'ring') && rect.x === r.x && rect.y === r.y && rect.width === r.width && rect.height === r.height);
  const brush = useInkRenderer();
  const drop = useMemo(() => local.kind === 'pointer' ? inkDrop(local.rect, local.from, seeded(local.id), inkWidth(local.rect), framed) : null,
    [local, framed]);
  const hex = /^#[0-9a-f]{6}$/i.test(color);
  // The drop waits for the brush art, so it lands once.
  if (drop && hex && brush === undefined) return null;
  let mark;
  if (!drop) mark = <InkStrokes strokes={strokes} color={color} drawMs={a.drawMs} calm={calm} />;
  else if (brush && hex) {
    // The splat sheet's drops are ragged and holed: wider than the round one to carry as much ink.
    const rand = seeded(`${a.id}:drop`);
    mark = <InkStrokes strokes={[]} drops={[{ c: drop.at, r: drop.R * 1.7, cell: Math.floor(rand() * 4), turn: rand() * 2 * Math.PI, at: 0 }]}
      color={color} drawMs={a.drawMs} calm={calm} />;
  } else {
    const [blob, ...splashes] = drop.paths;
    mark = (
      <g className={calm ? undefined : styles.splat} style={{ '--draw-ms': `${a.drawMs}ms` } as CSSProperties} fill={color}>
        <path d={blob} />
        {splashes.map((d, i) => <path key={i} className={calm ? undefined : styles.splash} d={d} />)}
      </g>
    );
  }
  return <g transform={`translate(${r.x} ${r.y})`}>{mark}</g>;
}

/** Sample an elliptical arc in the same top-left page coordinates as the path and pointer. */
function penLine(a: PageAnnotation): Point[] {
  const r = a.rect;
  if (a.kind === 'arc' && a.angles) {
    const [begin, end] = a.angles, c = center(r);
    const steps = Math.max(8, Math.ceil(Math.abs(end - begin) / 4));
    return Array.from({ length: steps + 1 }, (_, i) => {
      const theta = (begin + (end - begin) * i / steps) * Math.PI / 180;
      return { x: c.x + Math.cos(theta) * r.width / 2, y: c.y + Math.sin(theta) * r.height / 2 };
    });
  }
  return a.points ?? [];
}

/** Lift the pen between strokes. A whole sketch shares one close button and one drawing clock. */
function Sketch({ a, color, calm }: { a: PageAnnotation; color?: string; calm: boolean }) {
  const strokes = useMemo(() => {
    const points = a.points!, ends = [...(a.breaks ?? []), points.length];
    const lines = ends.map((end, i) => points.slice(ends[i - 1] ?? 0, end));
    const lengths = lines.map(line => line.slice(1).reduce((n, p, i) =>
      n + Math.hypot(p.x - line[i]!.x, p.y - line[i]!.y), 0));
    const total = lengths.reduce((n, len) => n + len, 0) || 1;
    let cursor = 0;
    const rand = seeded(a.id);
    return lines.flatMap((line, i) => {
      const at = cursor / total, len = lengths[i]!;
      cursor += len;
      if (!len) return [];
      const widths = line.map((_, j) => 2.4 + 1.6 * Math.sin(Math.PI * j / (line.length - 1)));
      return brush(line, nib(line, widths), 1, rand, at, len / total);
    });
  }, [a.id, a.points, a.breaks]);
  return <InkStrokes strokes={strokes} color={color ?? 'var(--annotate-line)'} drawMs={a.drawMs} calm={calm} pen />;
}

/** An ink pen line's strokes: even two endpoints have a downstroke, changing pressure and a tapered, dry lift. */
function penStrokes(a: PageAnnotation, line: Point[]): Stroke[] {
  const samples = [line[0]!];
  for (const end of line.slice(1)) {
    const start = samples.at(-1)!, dx = end.x - start.x, dy = end.y - start.y;
    const steps = clamp(Math.ceil(Math.hypot(dx, dy) / 4), 1, 64);
    for (let i = 1; i <= steps; i++) samples.push({ x: start.x + dx * i / steps, y: start.y + dy * i / steps });
  }
  const widths = samples.map((_, i) => {
    const t = i / (samples.length - 1);
    return inkWidth(a.rect) * (0.38 + 0.62 * smooth(0, 0.16, t)) * (1 - 0.8 * smooth(0.68, 1, t));
  });
  return brush(samples, nib(samples, widths), samples.length > 18 ? 0.83 : 1, seeded(a.id));
}

function Pen({ a, color, calm }: { a: PageAnnotation; color?: string; calm: boolean }) {
  const highlight = a.kind === 'highlight';
  const line = useMemo(() => penLine(a), [a.kind, a.angles, a.points, a.rect]);
  const inked = a.kind !== 'sketch' && Boolean(color) && !highlight && line.length >= 2;
  const strokes = useMemo(() => (inked ? penStrokes(a, line) : null), [inked, a.id, line]);
  if (a.kind === 'sketch') return <Sketch a={a} color={color} calm={calm} />;
  if (line.length < 2) return null;
  if (strokes && color) return <InkStrokes strokes={strokes} color={color} drawMs={a.drawMs} calm={calm} pen />;
  const style = { '--draw-ms': `${a.drawMs}ms`, animationTimingFunction: 'linear', stroke: highlight ? 'var(--ef-emph)' : color ?? 'var(--annotate-line)',
    strokeWidth: highlight ? 15 : a.kind === 'ink' ? 3.5 : 2, opacity: highlight ? 0.32 : 1 } as CSSProperties;
  return <path className={calm ? styles.line : `${styles.line} ${styles.draw}`} style={style}
    d={poly(line, false)} pathLength={1} />;
}

function Shape({ a, calm }: { a: PageAnnotation; calm: boolean }) {
  const r = a.rect, line = calm ? styles.line : `${styles.line} ${styles.draw}`;
  const timing = { '--draw-ms': `${a.drawMs}ms` } as CSSProperties;
  switch (a.kind) {
    case 'box':
      return <rect className={`${line} ${styles.box}`} style={timing} pathLength={1} x={r.x} y={r.y} width={r.width} height={r.height} />;
    case 'ring': {
      const c = center(r);
      return <ellipse className={line} style={timing} pathLength={1} cx={c.x} cy={c.y} rx={r.width / 2 + RING_PAD} ry={r.height / 2 + RING_PAD} />;
    }
    case 'arrow':
      return a.from ? <path className={line} style={timing} pathLength={1} d={arrowPath(a.from, r)} /> : null;
    case 'pointer': {
      const c = center(r), from = a.from ?? c;
      const fly = { ...timing, '--dx': `${from.x - c.x}px`, '--dy': `${from.y - c.y}px` } as CSSProperties;
      return (
        <g className={calm ? undefined : styles.fly} style={fly}>
          <circle className={styles.dot} cx={c.x} cy={c.y} r={POINTER_R} />
        </g>
      );
    }
    case 'label':
      return null;
  }
}

// Keep page colors when legible. Contrast is checked against the actual opaque fill, never the desktop behind it.
function readableInk(ink: string, paper: string) {
  const luminance = (hex: string) => {
    const linear = (i: number) => srgbLinear(Number.parseInt(hex.slice(i, i + 2), 16) / 255);
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5) + 0.05;
  };
  const fg = luminance(ink), bg = luminance(paper);
  if (Math.max(fg, bg) / Math.min(fg, bg) >= 4.5) return ink;
  return bg / 0.05 >= 1.05 / bg ? 'black' : 'white';
}

const pageFonts = { sans: 'system-ui, sans-serif', serif: 'ui-serif, serif', mono: 'ui-monospace, monospace' };

// Only the locally measured inline case uses the page's column. Leave model-directed cards and
// the character's handwriting alone. Measure the actual installed font before the first paint.
function ColumnText({ a, pointer }: { a: PageAnnotation; pointer: Point | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { family, ink, paper, weight } = a.typography!;
  const { x, y, width, height, above, size, lineHeight } = a.space!;
  const left = Math.max(0, a.rect.x + x), top = Math.max(0, a.rect.y + y);
  const maxWidth = Math.max(1, Math.min(width, window.innerWidth - left));
  const below = Math.min(height, window.innerHeight - top);
  const maxHeight = Math.max(1, below + Math.min(top, above));
  const [box, setBox] = useState({ width: 0, height: 0 });
  const font = family === 'serif' ? 'Georgia, ui-serif, serif' : pageFonts[family];
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const preferred = clamp(Math.round(size), 12, 28);
    const leading = clamp(Math.round(lineHeight), preferred, Math.ceil(preferred * 2.15));
    const apply = (px: number) => {
      el.style.fontSize = px + 'px';
      el.style.lineHeight = Math.max(px, Math.min(leading, Math.floor(maxHeight))) + 'px';
    };
    apply(preferred);
    el.style.maxWidth = 'none';
    const natural = el.getBoundingClientRect().width;
    el.style.maxWidth = maxWidth + 'px';
    // A slight reduction can avoid an orphan line. Keep deliberate breaks and wrap longer prose.
    const single = !a.text?.includes('\n');
    const fitted = Math.floor(preferred * maxWidth / natural);
    if (single && natural > maxWidth && fitted >= Math.max(12, preferred * 0.82)) apply(fitted);
    // In a short slot tighten leading before reducing the type further.
    if (el.offsetHeight > maxHeight) {
      const current = Number.parseFloat(el.style.fontSize);
      const rows = Math.ceil(el.offsetHeight / Number.parseFloat(el.style.lineHeight));
      el.style.lineHeight = Math.max(current, Math.floor(maxHeight / rows)) + 'px';
      if (el.offsetHeight > maxHeight) {
        apply(12);
        el.style.lineHeight = '1.2';
      }
    }
    setBox({ width: el.offsetWidth, height: el.offsetHeight });
  }, [a.text, font, weight, size, lineHeight, maxWidth, maxHeight]);

  const rise = Math.min(above, Math.max(0, box.height - below));
  const at = { left: clamp(left, 0, window.innerWidth - box.width), top: clamp(top - rise, 0, window.innerHeight - box.height) };
  const over = pointer && within({ x: at.left, y: at.top, ...box }, pointer, HOVER_PAD);
  return (
    <span ref={ref} data-glass className={styles.pageText} data-layout="inline" data-kind={a.kind}
      style={{ ...at, fontFamily: font, fontWeight: weight, color: readableInk(ink, paper) }}>
      {a.text}
      {over && <CloseMark id={a.id} />}
    </span>
  );
}

/** The text pill beside the annotation, shown once its line is drawn; a label in ink has a short stroke under it. */
function Label({ a, calm, ink, pointer }: { a: PageAnnotation; calm: boolean; ink?: string; pointer: Point | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const size = useOwnSize(ref);
  // An ink loop lies wider round its control than a plain line: the label goes beside the loop.
  const room = ink !== undefined && (a.kind === 'box' || a.kind === 'ring') ? INK_PAD + inkWidth(a.rect) * 2 + 4 : 0;
  const r = { x: a.rect.x - room, y: a.rect.y - room, width: a.rect.width + 2 * room, height: a.rect.height + 2 * room };
  const at = a.kind === 'hand' || a.typography?.layout === 'inline' ? { left: clamp(r.x, 0, window.innerWidth - size.w), top: clamp(r.y, 0, window.innerHeight - size.h) }
    : labelPosition(r, size.w, size.h);
  const style = { ...at, '--draw-ms': `${a.kind === 'label' ? 0 : a.drawMs}ms` } as CSSProperties;
  const inked = !a.typography && ink !== undefined && (a.kind === 'label' || a.kind === 'hand');
  const under = useMemo(() => (inked ? inkUnderline(size.w, size.h, seeded(a.id)) : []), [inked, a.id, size.w, size.h]);
  if (a.typography) {
    const { family, size: fontSize, weight: fontWeight, ink: foreground, paper, layout } = a.typography;
    const [heading, ...lines] = a.text!.split(/\r?\n/);
    const over = pointer && within({ x: at.left, y: at.top, width: size.w, height: size.h }, pointer, HOVER_PAD);
    return (
      <span ref={ref} data-glass className={styles.pageText} data-kind={a.kind} data-layout={layout}
        style={{ ...at, fontSize, fontWeight, fontFamily: pageFonts[family], backgroundColor: paper,
          color: readableInk(foreground, paper) }}>
        {a.kind === 'note' && lines.length > 0 ? <><strong>{heading}</strong>{lines.join('\n')}</> : a.text}
        {over && <CloseMark id={a.id} />}
      </span>
    );
  }
  if (a.kind === 'note') {
    const [title, ...body] = a.text!.split(/\r?\n/);
    const over = pointer && within({ x: at.left, y: at.top, width: size.w, height: size.h }, pointer, HOVER_PAD);
    return (
      <span ref={ref} data-glass className={calm ? styles.note : styles.noteIn} data-kind="note" style={at}>
        <HudBrief heading={title!}>{body.join('\n')}</HudBrief>
        {over && <CloseMark id={a.id} />}
      </span>
    );
  }
  const pill = (
    <span ref={ref} data-glass={a.fading ? undefined : ''} data-fading={a.fading && !calm || undefined} className={a.kind === 'hand' ? (calm ? styles.hand : `${styles.hand} ${styles.write}`) :
      calm ? styles.label : `${styles.label} ${styles.fade}`} style={a.kind === 'hand' ? { ...style, color: ink } : style}
      data-kind={a.kind === 'label' || a.kind === 'hand' ? a.kind : undefined}>
      {a.text}
    </span>
  );
  if (!inked) return pill;
  return (
    <>
      {pill}
      <svg className={styles.underline} style={{ ...at, width: size.w, height: size.h + 12 }} aria-hidden="true" data-underline>
        <InkStrokes strokes={under} color={ink!} drawMs={a.drawMs} calm={calm} />
      </svg>
    </>
  );
}

function CloseMark({ id, at }: { id: string; at?: CSSProperties }) {
  const { t } = useTranslation('surfaces');
  return (
    <span className={styles.close} style={at} data-region>
      <IconBtn
        icon="close"
        shape="round"
        label={t('annotate.close')}
        onClick={() => {
          const bridge = getBridge();
          void bridge.annotate.dismiss(id).catch((e: unknown) => {
            bridge.desktop.notice(t('annotate.dismissFailed', { reason: failureText({ status: 0, ...bridgeFailure(e) }).text }));
          });
        }}
      />
    </span>
  );
}

/** `stack.html#/annotate`: her annotations over other apps' windows (box, ring, arrow, label, pointer), drawn in as they
 *  appear. Native covers her screen with the page while she has any and lets clicks through; the pointer over one shows its
 *  close button, the only part that takes a click. */
export function AnnotateRoot() {
  const ref = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<AnnotateOverlayState>({ annotations: [] });
  const [pointer, setPointer] = useState<Point | null>(null);
  const [calm] = useState(fxCalm);
  useEffect(() => getBridge().annotate.onState(setState), []);
  useEffect(() => {
    const move = (e: MouseEvent) => setPointer({ x: e.clientX, y: e.clientY });
    const leave = () => setPointer(null);
    window.addEventListener('mousemove', move);
    document.documentElement.addEventListener('mouseleave', leave);
    return () => {
      window.removeEventListener('mousemove', move);
      document.documentElement.removeEventListener('mouseleave', leave);
    };
  }, []);
  useRegions(ref);

  const list = state.annotations, ink = state.style?.stroke === 'ink' ? state.style.color : undefined;
  // The one drawn last is on top.
  const hovered = pointer ? list.findLast((a) => !a.fading && !a.typography && a.kind !== 'note' && within(a.rect, pointer, HOVER_PAD)) : undefined;
  const corner = hovered && {
    left: clamp(hovered.rect.x + hovered.rect.width, CLOSE_HALF, window.innerWidth - CLOSE_HALF),
    top: clamp(hovered.rect.y, CLOSE_HALF, window.innerHeight - CLOSE_HALF),
  };
  // The drawn marks do not follow the pointer: a move re-renders only the texts and the close button.
  const marks = useMemo(() => (
    <>
      {list.some(a => a.kind === 'highlight') && (
        <svg className={styles.highlighter} aria-hidden="true">
          {list.filter(a => a.kind === 'highlight').map(a => <g key={a.id} className={a.fading && !calm ? styles.vanish : undefined}><Pen a={a} calm={calm} /></g>)}
        </svg>
      )}
      <svg className={ink === undefined ? styles.layer : `${styles.layer} ${styles.ink}`} aria-hidden="true">
        {list.filter(a => !a.typography && a.kind !== 'highlight' && a.kind !== 'note').map((a) => (
          <g key={`${a.id}:${a.kind}`} data-kind={a.kind} className={a.fading && !calm ? styles.vanish : undefined}>
            {a.points || a.angles ? <Pen a={a} color={ink} calm={calm} /> :
              ink === undefined ? <Shape a={a} calm={calm} /> : <InkShape a={a} color={ink} calm={calm} annotations={list} />}
          </g>
        ))}
      </svg>
    </>
  ), [list, ink, calm]);
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      {marks}
      {list.map((a) => a.text !== undefined && (a.space && a.typography?.layout === 'inline'
        ? <ColumnText key={a.id} a={a} pointer={pointer} />
        : <Label key={`${a.id}:${a.kind}`} a={a} calm={calm} ink={ink} pointer={pointer} />))}
      {hovered && <CloseMark id={hovered.id} at={corner} />}
    </div>
  );
}
