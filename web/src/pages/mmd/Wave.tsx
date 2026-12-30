import { useEffect, useLayoutEffect, useRef } from 'react';
import { fxCalm } from '../../ui';
import type { TimeView } from './useTimeView';
import styles from './Deck.module.css';

/** Px from one bar to the next, and of the bar. */
const PITCH = 5, BAR = 3;
/** Seconds of the music from one bar to the next around where she is, and how many bars either way that reaches. */
const STEP_S = 0.09, REACH = 14;
/** How high the loudest bar away from there stands, of the bars' room. */
const REST = 0.65;
/** Seconds either way that a sound there is measured against: a song loud all along moves the bars too. */
const AROUND_S = 3;

interface WaveProps {
  /** Where she is, or where the pointer holds the head. */
  t: number;
  /** Seconds of the dance in one second; 0 while it stands. */
  rate: number;
  total: number;
  view: TimeView;
  /** `MmdDetail.lanes.loudness`; null without music. */
  loudness: number[] | null;
}

/** The music of `view` on the bar, lit up to where she is. Around there the bars move with what sounds now. It keeps the bar's `--f`, between two reports as well. */
export function Wave({ t, rate, total, view, loudness }: WaveProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const paint = (now: number) => {
    const el = canvas.current!, f = view.span > 0 ? (Math.min(now, total) - view.from) / view.span : 0;
    el.parentElement!.style.setProperty('--f', String(f));
    el.parentElement!.toggleAttribute('data-elsewhere', f < 0 || f > 1);
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const w = el.clientWidth, h = el.clientHeight, dpr = devicePixelRatio;
    if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) [el.width, el.height] = [Math.round(w * dpr), Math.round(h * dpr)];
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!loudness || total <= 0) return;
    /** How loud it is at `s`, 0 to 1; the slices' middles have their own, and between two it is on the line from one to the other. */
    const loud = (s: number) => {
      const x = (s / total) * loudness.length - 0.5, k = Math.floor(x), a = loudness[k] ?? 0;
      return (a + ((loudness[k + 1] ?? 0) - a) * (x - k)) ** 2;
    };
    let [weight, mean, square] = [0, 0, 0];
    for (let s = -AROUND_S; s <= AROUND_S; s += 0.25) {
      const w1 = 1 - Math.abs(s) / (AROUND_S + 0.25), v = loud(now + s);
      [weight, mean, square] = [weight + w1, mean + w1 * v, square + w1 * v * v];
    }
    mean /= weight;
    const spread = Math.sqrt(Math.max(0, square / weight - mean * mean));
    /** Its height there: the middle for the usual loudness of these seconds, nothing in silence. */
    const beat = (s: number) => Math.min(1, mean * 8) * Math.min(1, Math.max(0.06, 0.5 + (0.3 * (loud(s) - mean)) / (spread + 0.01)));
    const css = getComputedStyle(el), lit = css.getPropertyValue('--ef-accent'), rest = css.getPropertyValue('--ef-k-w35');
    for (let x = 0; x < w; x += PITCH) {
      const from = (x - f * w) / PITCH, near = rate > 0 ? Math.exp(-((from / REACH) ** 2) * 2) : 0;
      const high = REST * loud(view.from + ((x + BAR / 2) / w) * view.span) * (1 - near) + beat(now + from * STEP_S) * near;
      ctx.fillStyle = x <= f * w ? lit : rest;
      ctx.fillRect(x, h - h * high, BAR, h * high);
    }
  };
  const draw = useRef(paint);
  draw.current = paint;
  /** `t` as of `at`. */
  const last = useRef({ t, at: 0 });
  useLayoutEffect(() => {
    last.current = { t, at: performance.now() };
    draw.current(t);
  }, [t, rate, total, view.from, view.span, loudness]);
  useEffect(() => {
    if (rate <= 0 || fxCalm()) return;
    let frame = 0;
    const step = () => {
      draw.current(last.current.t + ((performance.now() - last.current.at) / 1000) * rate);
      frame = requestAnimationFrame(step);
    };
    const run = () => {
      cancelAnimationFrame(frame);
      if (!document.hidden) frame = requestAnimationFrame(step);
    };
    run();
    document.addEventListener('visibilitychange', run);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', run);
    };
  }, [rate]);
  useEffect(() => {
    const ro = new ResizeObserver(() => draw.current(last.current.t));
    ro.observe(canvas.current!);
    return () => ro.disconnect();
  }, []);
  return <canvas ref={canvas} className={styles.wave} aria-hidden="true" />;
}
