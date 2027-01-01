import { useEffect, useRef, useState } from 'react';
import type { PageAnnotation } from '../../../../protocol/ui-bridge/annotations.mts';
import type { Point } from './inkBrush';
import styles from './MarkCursor.module.css';

/** How long the cursor stays once nothing is pointed at, ms: longer than the pause between two steps. */
const REST_MS = 900;
const PRESS_MS = 110;
/** A press comes when it comes: a cursor still on its way is there this soon, ms. */
const HURRY_MS = 50;

/** Flight time over `d` px, ms: grows with the logarithm of the way, as a hand's does. */
const flight = (d: number) => Math.min(360, 60 + 52 * Math.log2(1 + d / 40));

const middle = (r: PageAnnotation['rect']): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

/** Her own mouse pointer: it flies to what she points at or works on, turns to the next place from where it is, and dips with a
 *  ripple at each press; a drag it presses at its start and takes to its end. Only its transform changes from frame to frame. */
export function MarkCursor({ list, calm }: { list: PageAnnotation[]; calm: boolean }) {
  const arrow = useRef<HTMLDivElement>(null);
  const at = useRef<{ p: Point; v: Point } | null>(null);
  const press = useRef(-Infinity);
  /** The drag that was pressed at its start already. */
  const begun = useRef<string>(undefined);
  const live = list.filter((a) => !a.fading);
  const drag = live.findLast((a) => a.act && a.kind === 'arrow');
  const ring = live.findLast((a) => a.act && a.kind === 'ring');
  const pointer = live.findLast((a) => a.kind === 'hold') ?? drag ?? live.findLast((a) => a.kind === 'pointer') ?? ring;
  const to = pointer && middle(pointer.rect), from = pointer?.from;
  const [ripples, setRipples] = useState<{ id: string; p: Point }[]>([]);
  const pressed = (drag ?? ring)?.id, x = to?.x, y = to?.y;

  const ripple = (id: string, p: Point) => {
    press.current = performance.now();
    setRipples((was) => [...was.slice(-2), { id, p: { ...p } }]);
  };

  useEffect(() => {
    if (ring && !drag) ripple(ring.id, middle(ring.rect));
  }, [pressed]);

  useEffect(() => {
    if (ring && !drag) setRipples((was) => was.map((r) => (r.id === ring.id ? { ...r, p: middle(ring.rect) } : r)));
  }, [x, y]);

  useEffect(() => {
    const el = arrow.current!;
    if (x === undefined || y === undefined) {
      const rest = setTimeout(() => {
        el.dataset.shown = 'false';
        at.current = null;
      }, REST_MS);
      return () => clearTimeout(rest);
    }
    const s = at.current ??= { p: calm ? { x, y } : from ? { ...from } : { x: x + 36, y: y + 36 }, v: { x: 0, y: 0 } };
    el.dataset.shown = 'true';
    let last = performance.now(), request = 0, start = calm || pointer !== drag || begun.current === drag?.id ? undefined : from;
    // Critically damped: about 1 % of the way is left after that time.
    const rate = (ms: number) => 6600 / ms, way = () => flight(Math.hypot(x - s.p.x, y - s.p.y));
    let w = rate(start || last - press.current < PRESS_MS ? HURRY_MS : way());
    const frame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, now - last) / 1000);
      last = now;
      if (start && Math.hypot(s.p.x - start.x, s.p.y - start.y) < 2) {
        ripple(drag!.id, start);
        begun.current = drag!.id;
        start = undefined;
        w = rate(way());
      }
      const next = start ?? { x, y }, e = Math.exp(-w * dt);
      for (const k of ['x', 'y'] as const) {
        const goal = next[k], off = s.p[k] - goal, c = s.v[k] + w * off;
        s.p[k] = goal + (off + c * dt) * e;
        s.v[k] = (s.v[k] - w * c * dt) * e;
      }
      const left = Math.hypot(s.p.x - x, s.p.y - y), down = (now - press.current) / PRESS_MS;
      const there = calm || (!start && left < 0.3);
      if (there) Object.assign(s, { p: { x, y }, v: { x: 0, y: 0 } });
      const dip = down < 2 ? 1 - 0.16 * Math.sin((Math.PI * Math.max(0, down)) / 2) : 1;
      el.style.transform = `translate(${s.p.x}px, ${s.p.y}px) scale(${dip})`;
      if (!there || down < 2) request = requestAnimationFrame(frame);
    };
    frame(last);
    return () => cancelAnimationFrame(request);
  }, [x, y, pressed, calm]);

  return (
    <>
      {!calm && ripples.map((r) => <span key={r.id} className={styles.ripple} style={{ left: r.p.x, top: r.p.y }}
        onAnimationEnd={() => setRipples((was) => was.filter((o) => o.id !== r.id))} />)}
      <div ref={arrow} className={styles.cursor} data-cursor="" data-shown="false" aria-hidden="true">
        <svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 2v18.2l4.7-4.3 3.2 7.3 3.6-1.6-3.2-7.1h6.5z" /></svg>
      </div>
    </>
  );
}
