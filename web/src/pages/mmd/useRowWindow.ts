import { createElement, useLayoutEffect, useState, type ReactNode, type RefObject } from 'react';

/** Rows drawn past each edge of the visible part, and all there are before the list is measured. */
const OVERSCAN = 12;

/** Draw the rows near the viewport plus each pinned row and its keyboard neighbours.
 *  The library's one open inspector shifts the visible range by less than OVERSCAN. */
export function useRowWindow(list: RefObject<HTMLElement | null>, count: number, ...pins: number[]) {
  const [near, setNear] = useState({ from: 0, to: 2 * OVERSCAN, pitch: 0, gap: 0 });
  useLayoutEffect(() => {
    const el = list.current;
    let panel = el?.parentElement ?? null;
    while (panel && !/auto|scroll/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement;
    if (!el || !panel) return;
    const scroller = panel;
    const measure = () => {
      const row = el.querySelector<HTMLElement>('[data-row]')?.firstElementChild;
      if (!row) return;
      const gap = parseFloat(getComputedStyle(el).rowGap);
      const pitch = row.getBoundingClientRect().height + gap;
      if (!(pitch > 0)) return;
      const above = scroller.getBoundingClientRect().top - el.getBoundingClientRect().top;
      // In steps of OVERSCAN / 2, so that a scroll draws again only every few rows.
      const step = OVERSCAN / 2, first = Math.floor(above / pitch / step) * step;
      const from = Math.max(0, first - OVERSCAN), to = first + Math.ceil(scroller.clientHeight / pitch) + OVERSCAN + step;
      setNear((n) => (n.from === from && n.to === to && n.pitch === pitch && n.gap === gap ? n : { from, to, pitch, gap }));
    };
    measure();
    scroller.addEventListener('scroll', measure, { passive: true });
    const sizes = new ResizeObserver(measure);
    sizes.observe(scroller);
    sizes.observe(el);
    return () => {
      scroller.removeEventListener('scroll', measure);
      sizes.disconnect();
    };
  }, [list, count]);
  return (row: (i: number) => ReactNode) => {
    const drawn = new Set<number>();
    for (let i = near.from; i < Math.min(count, near.to); i++) drawn.add(i);
    // Tab can enter at either end. A short search result always has a row to measure.
    for (const at of [0, count - 1, ...pins]) {
      if (at < 0) continue;
      for (let i = Math.max(0, at - 1); i <= Math.min(count - 1, at + 1); i++) drawn.add(i);
    }
    const out: ReactNode[] = [];
    let next = 0;
    const gap = (to: number) => {
      // A flex gap stands beside the spacer too.
      if (to > next) out.push(createElement('li', { key: `gap-${next}`, role: 'none', 'aria-hidden': true, style: { height: (to - next) * near.pitch - near.gap } }));
      next = to + 1;
    };
    for (const i of [...drawn].sort((a, b) => a - b)) {
      gap(i);
      out.push(row(i));
    }
    gap(count);
    return out;
  };
}
