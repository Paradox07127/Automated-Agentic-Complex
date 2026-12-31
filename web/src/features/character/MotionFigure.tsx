import { useEffect, useLayoutEffect, useRef } from 'react';
import type { Figure } from './figures';
import styles from './MotionFigure.module.css';

/** Widths of the parts and lines, in heights of the figure. */
const WIDTH = { arm: 0.098, leg: 0.108, trunk: 0.105, head: 0.176 };
const LINE = 0.019;
const RIM = 0.034;
/** The picture's side: a figure at arm's length fits it, and a longer one is made smaller. */
const SPAN = 1.2;

/** The game's flat figure: a white body in thin grey lines on a white rim. */
function draw(ctx: CanvasRenderingContext2D, side: number, figure: Figure, colors: { body: string; line: string }) {
  const points = figure.map(([kind, ...at]) => ({ kind, at: Array.from({ length: at.length / 2 }, (_, i) => ({ x: at[2 * i]! / 1000, y: -at[2 * i + 1]! / 1000 })) }));
  const flat = points.flatMap((p) => p.at);
  const [x0, x1] = [Math.min(...flat.map((p) => p.x)), Math.max(...flat.map((p) => p.x))];
  const [y0, y1] = [Math.min(...flat.map((p) => p.y)), Math.max(...flat.map((p) => p.y))];
  const scale = side / Math.max(SPAN, x1 - x0 + 0.31, y1 - y0 + 0.31);
  ctx.setTransform(scale, 0, 0, scale, side / 2 - ((x0 + x1) / 2) * scale, side / 2 - ((y0 + y1) / 2) * scale);
  ctx.lineCap = ctx.lineJoin = 'round';
  const stroke = (at: { x: number; y: number }[], width: number, color: string, closed = false) => {
    ctx.beginPath();
    at.forEach((p) => ctx.lineTo(p.x, p.y));
    if (at.length === 1) ctx.lineTo(at[0]!.x, at[0]!.y + 1e-4);
    if (closed) ctx.closePath();
    ctx.lineWidth = width;
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.stroke();
    if (closed) ctx.fill();
  };
  const all = (more: number, color: string) => points.forEach((p) => stroke(p.at, WIDTH[p.kind] + more, color, p.kind === 'trunk'));
  all(0, colors.body);
  // Within the body: each part's line over what lies behind it, open where a limb leaves the trunk.
  ctx.globalCompositeOperation = 'source-atop';
  for (const { kind, at } of points) {
    if (kind === 'trunk') {
      const [a, b, c, d] = at as [Point, Point, Point, Point];
      stroke([d, a, b, c], WIDTH.trunk + 1.7 * LINE, colors.line);
      stroke([c, d], WIDTH.trunk + 3 * LINE, colors.body);
    } else {
      stroke(at, WIDTH[kind] + 1.7 * LINE, colors.line);
      if (kind !== 'head') stroke([at[0]!], WIDTH[kind] + 3 * LINE, colors.body);
    }
    stroke(at, WIDTH[kind], colors.body, kind === 'trunk');
  }
  ctx.globalCompositeOperation = 'destination-over';
  all(2 * LINE, colors.line);
  all(2 * (LINE + RIM), colors.body);
}

type Point = { x: number; y: number };

export function MotionFigure({ figure, size }: { figure: Figure; size: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const colors = useRef({ body: '', line: '' });
  // Every figure of a list reads its colours before any of them is drawn: sizing a canvas makes the next read compute styles again.
  useLayoutEffect(() => {
    const css = getComputedStyle(ref.current!);
    colors.current = { body: css.getPropertyValue('--figure-body').trim(), line: css.getPropertyValue('--figure-line').trim() };
  }, [figure, size]);
  useEffect(() => {
    const canvas = ref.current!, ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = canvas.height = Math.round(size * window.devicePixelRatio);
    draw(ctx, canvas.width, figure, colors.current);
  }, [figure, size]);
  return <canvas ref={ref} className={styles.figure} style={{ width: size, height: size }} aria-hidden="true" />;
}
