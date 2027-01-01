import { useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { MmdDetail } from '../../bridge';
import { minSec } from '../../domain/time';
import type { TimeView } from './useTimeView';
import styles from './Deck.module.css';

/** Px between two times on the ruler, at least, and the seconds that may lie between them. */
const APART = 84, STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60];
const LANES = ['mouth', 'face'] as const;

/** Over the music's bars while the bar is zoomed: the times, and how far the mouth and the rest of the face move. */
export function Lanes({ view, total, lanes }: { view: TimeView; total: number; lanes: MmdDetail['lanes'] | undefined }) {
  const { t } = useTranslation('mmd');
  const canvas = useRef<HTMLCanvasElement>(null);
  const paint = () => {
    const el = canvas.current!, ctx = el.getContext('2d');
    if (!ctx) return;
    const w = el.clientWidth, h = el.clientHeight, dpr = devicePixelRatio;
    [el.width, el.height] = [Math.round(w * dpr), Math.round(h * dpr)];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const css = getComputedStyle(el), ink = (name: string) => css.getPropertyValue(name);
    const step = STEPS.find((s) => (s / view.span) * w >= APART) ?? STEPS.at(-1)!;
    ctx.font = `11px ${ink('--ef-font-num')}`;
    ctx.textBaseline = 'middle';
    for (let k = Math.ceil(view.from / step); k * step <= view.from + view.span; k += 1) {
      const s = k * step, x = ((s - view.from) / view.span) * w;
      ctx.fillStyle = ink('--ef-k-w20');
      ctx.fillRect(x, 0, 1, h);
      ctx.fillStyle = ink('--ef-k-w82');
      const time = `${minSec(Math.floor(s))}${s % 1 ? '.5' : ''}`;
      if (x + 4 + ctx.measureText(time).width < w) ctx.fillText(time, x + 4, 7);
    }
    LANES.forEach((lane, i) => {
      const values = lanes?.[lane];
      if (!values) return;
      const foot = 30 + i * 16;
      ctx.fillStyle = ink(lane === 'mouth' ? '--ef-accent' : '--ef-k-w82');
      ctx.beginPath();
      ctx.moveTo(0, foot);
      const bin = (x: number) => Math.min(values.length - 1, Math.floor(((view.from + (x / w) * view.span) / total) * values.length));
      for (let x = 0; x <= w; x += 1) {
        // The highest of all it covers: a short move is not left out of a long view.
        const v = Math.max(0, ...values.slice(bin(x), Math.max(bin(x) + 1, bin(x + 1))));
        ctx.lineTo(x, foot - 13 * Math.min(1, v));
      }
      ctx.lineTo(w, foot);
      ctx.fill();
    });
  };
  const draw = useRef(paint);
  draw.current = paint;
  useLayoutEffect(() => draw.current(), [view.from, view.span, total, lanes]);
  useEffect(() => {
    const ro = new ResizeObserver(() => draw.current());
    ro.observe(canvas.current!);
    return () => ro.disconnect();
  }, []);
  return (
    <span className={styles.lanes} aria-hidden="true">
      <canvas ref={canvas} />
      {LANES.map((lane) => lanes?.[lane] && <b key={lane} data-lane={lane}>{t(`timeline.lanes.${lane}`)}</b>)}
    </span>
  );
}
