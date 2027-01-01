import { useEffect, useRef, type RefObject } from 'react';
import styles from './BubblePop.module.css';

/** From the first frame to the last drop gone. */
export const POP_MS = 420;
/** It swells, then the hole runs over the card from where the lap closed. */
const SWELL_MS = 60;
const TEAR_MS = 130;
/** The tear starts quick and slows: its radius goes by this power of its time. */
const TEAR_POW = 0.85;
/** What the canvas covers past the card: the tail and how far the drops fly. */
const PAD = 20;
const PIECES = 20;

interface Bit {
  /** When the tear reaches it. */
  at: number;
  ms: number;
  x: number;
  y: number;
  /** How far it flies out, and its turn (a piece of the edge) or its radius (a drop). */
  dx: number;
  dy: number;
  turn: number;
  r: number;
  color: string;
  points: DOMPoint[] | null;
}

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const easeOut = (v: number) => 1 - (1 - v) ** 3;
const between = (a: number, b: number) => a + (b - a) * Math.random();

/** The edge in `PIECES` short arcs and as many drops, each flying straight out from where it was. */
function bitsOf(edge: SVGGeometryElement, reach: number, ring: string, fill: string): Bit[] {
  const total = edge.getTotalLength(), start = edge.getPointAtLength(0);
  const bit = (s: number, out: number, ms: number): Omit<Bit, 'turn' | 'r' | 'color' | 'points'> => {
    const p = edge.getPointAtLength(s), a = edge.getPointAtLength(Math.max(0, s - 1)), b = edge.getPointAtLength(Math.min(total, s + 1));
    const n = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const at = SWELL_MS + TEAR_MS * clamp(Math.hypot(p.x - start.x, p.y - start.y) / reach) ** (1 / TEAR_POW);
    // The outline runs clockwise, so its left is outside.
    return { at, ms, x: p.x, y: p.y, dx: ((b.y - a.y) / n) * out, dy: ((a.x - b.x) / n) * out };
  };
  return Array.from({ length: PIECES }, (_, i): Bit[] => {
    const s = (total * (i + between(0, 0.15))) / PIECES, len = (total / PIECES) * between(0.55, 0.85);
    const points = Array.from({ length: 9 }, (_, j) => edge.getPointAtLength(Math.min(total, s + (len * j) / 8)));
    return [
      { ...bit(Math.min(total, s + len / 2), between(7, 12), 190), turn: between(-0.6, 0.6), r: 0, color: ring, points },
      { ...bit((total * (i + between(0, 0.9))) / PIECES, between(10, 15), 230), turn: 0, r: between(1.4, 2.8), color: i % 4 ? ring : fill, points: null },
    ];
  }).flat();
}

/** The bubble under `root` bursts after `waitMs`, as its time has run out: from where the lap of its time closed, a hole runs
 *  over the card and its edge breaks into pieces and drops. */
export function BubblePop({ root, waitMs }: { root: RefObject<Element | null>; waitMs: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let frame = 0;
    let undo = () => {};
    const t = setTimeout(() => {
      const card = root.current?.querySelector<HTMLElement>('[data-talk="bubble"]'), edge = card?.querySelector<SVGGeometryElement>('[data-timer]');
      // `willReadFrequently` has the CPU draw it: a canvas of the GPU's takes its process another 150 MB for the burst.
      const canvas = ref.current, ink = canvas?.getContext('2d', { willReadFrequently: true });
      if (!card || !edge || !canvas || !ink) return;
      const w = card.offsetWidth, h = card.offsetHeight, reach = Math.hypot(w, h), px = window.devicePixelRatio;
      canvas.width = (w + 2 * PAD) * px;
      canvas.height = (h + 2 * PAD) * px;
      canvas.style.width = `${w + 2 * PAD}px`;
      canvas.style.height = `${h + 2 * PAD}px`;
      canvas.style.left = `${card.offsetLeft - PAD}px`;
      canvas.style.top = `${card.offsetTop - PAD}px`;
      const shape = card.querySelector('svg path')!;
      const bits = bitsOf(edge, reach, getComputedStyle(edge).stroke, getComputedStyle(shape).fill);
      const hole = edge.getPointAtLength(0);
      // A new line may take the same card: it gets its looks back.
      undo = () => {
        card.removeAttribute('data-torn');
        card.style.clipPath = '';
      };
      const began = performance.now();
      const draw = (now: number) => {
        const t = now - began;
        const tear = (t - SWELL_MS) / TEAR_MS;
        card.dataset.torn = tear >= 1 ? 'gone' : '';
        card.style.setProperty('--swell', String(1 + 0.02 * easeOut(clamp(t / SWELL_MS))));
        const r = reach * clamp(tear) ** TEAR_POW;
        card.style.clipPath = `path(evenodd, 'M${-PAD} ${-PAD}H${w + PAD}V${h + PAD}H${-PAD}ZM${hole.x - r} ${hole.y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z')`;
        ink.setTransform(px, 0, 0, px, PAD * px, PAD * px);
        ink.clearRect(-PAD, -PAD, w + 2 * PAD, h + 2 * PAD);
        for (const b of bits) {
          const u = (t - b.at) / b.ms;
          if (u <= 0 || u >= 1) continue;
          const e = easeOut(u);
          ink.save();
          ink.globalAlpha = 1 - u ** 3;
          ink.translate(b.x + b.dx * e, b.y + b.dy * e + 5 * u * u);
          ink.beginPath();
          if (b.points) {
            ink.rotate(b.turn * e);
            ink.scale(1 - 0.75 * u, 1 - 0.75 * u);
            for (const p of b.points) ink.lineTo(p.x - b.x, p.y - b.y);
            ink.lineWidth = 2;
            ink.strokeStyle = b.color;
            ink.stroke();
          } else {
            ink.arc(0, 0, b.r * (1 - 0.7 * u), 0, 2 * Math.PI);
            ink.fillStyle = b.color;
            ink.fill();
          }
          ink.restore();
        }
        if (t < POP_MS) frame = requestAnimationFrame(draw);
      };
      draw(began);
    }, waitMs);
    return () => {
      clearTimeout(t);
      cancelAnimationFrame(frame);
      undo();
    };
  }, [root, waitMs]);
  return <canvas ref={ref} className={styles.drops} aria-hidden="true" />;
}
