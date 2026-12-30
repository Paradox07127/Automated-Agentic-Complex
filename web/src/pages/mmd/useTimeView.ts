import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';

/** The seconds of the dance that the bar shows. */
export interface TimeView { from: number; span: number }

/** The fewest seconds over the whole bar. */
const SPAN_MIN = 2;
/** The zoom key shows this much of the dance, and at least so many seconds. */
const KEY_SHARE = 0.1, KEY_MIN_S = 6;
/** A wheel scales the span by exp(deltaY × this), a pinch (Chromium's wheel with `ctrlKey`) by exp(deltaY × PINCH_PER_PX). */
const WHEEL_PER_PX = 0.002, PINCH_PER_PX = 0.01;
/** Pixels a line of a line-mode wheel counts. */
const LINE_PX = 33;

/** What of a dance of `total` seconds the bar shows: the wheel over it zooms at the pointer, sideways or with Shift it moves along. While it is
 *  zoomed the page turns with `t`, unless the user has moved it away from there. `id`: another dance is shown whole again. */
export function useTimeView(bar: RefObject<HTMLElement | null>, id: string | undefined, total: number, t: number) {
  const [part, setPart] = useState<TimeView | null>(null);
  const [of, setOf] = useState(id);
  if (of !== id) {
    setOf(id);
    setPart(null);
  }
  const follows = useRef(true);
  const show = (from: number, span: number) => setPart(span >= total * 0.98 ? null : { from: clamp(from, 0, total - span), span });
  const view = part ?? { from: 0, span: total };
  const wheel = useEffectEvent((e: WheelEvent) => {
    if (total <= SPAN_MIN) return;
    e.preventDefault();
    const line = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : 1, r = bar.current!.getBoundingClientRect();
    const along = e.shiftKey ? e.deltaX || e.deltaY : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : null;
    if (along !== null) {
      follows.current = false;
      return show(view.from + ((along * line) / r.width) * view.span, view.span);
    }
    const x = clamp((e.clientX - r.left) / r.width, 0, 1);
    const span = clamp(view.span * Math.exp(e.deltaY * line * (e.ctrlKey ? PINCH_PER_PX : WHEEL_PER_PX)), SPAN_MIN, total);
    show(view.from + x * (view.span - span), span);
  });
  useEffect(() => {
    const el = bar.current!;
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  const inside = t >= view.from && t <= view.from + view.span;
  useEffect(() => {
    if (inside) follows.current = true;
    else if (part && follows.current) show(t - part.span * 0.1, part.span);
  }, [inside, t]);
  return {
    view,
    zoomed: part !== null,
    toggle: () => {
      const span = Math.max(KEY_MIN_S, total * KEY_SHARE);
      follows.current = true;
      if (part) setPart(null);
      else show(t - span / 2, span);
    },
    /** The next place of `t` is shown, wherever the user had moved to. */
    follow: () => void (follows.current = true),
  };
}
