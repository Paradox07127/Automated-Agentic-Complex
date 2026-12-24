import { useLayoutEffect, useState, type RefObject } from 'react';

/** Rows drawn past each edge of the visible part, and all there are before the list is measured. */
const OVERSCAN = 12;

/** Which of `count` rows of one height are near the visible part of the `list` in its scrolling panel, as [first, past the last]; `pitch` is
 *  the px from one row to the next. A row that is taller only shifts what is drawn by less than OVERSCAN. */
export function useRowWindow(list: RefObject<HTMLElement | null>, count: number): { from: number; to: number; pitch: number } {
  const [near, setNear] = useState({ from: 0, to: 2 * OVERSCAN, pitch: 0 });
  useLayoutEffect(() => {
    const el = list.current;
    let panel = el?.parentElement ?? null;
    while (panel && !/auto|scroll/.test(getComputedStyle(panel).overflowY)) panel = panel.parentElement;
    if (!el || !panel) return;
    const scroller = panel;
    const measure = () => {
      const row = el.querySelector<HTMLElement>('[data-row]')?.firstElementChild;
      if (!row) return;
      const pitch = row.getBoundingClientRect().height + parseFloat(getComputedStyle(el).rowGap);
      if (!(pitch > 0)) return;
      const above = scroller.getBoundingClientRect().top - el.getBoundingClientRect().top;
      // In steps of OVERSCAN / 2, so that a scroll draws again only every few rows.
      const step = OVERSCAN / 2, first = Math.floor(above / pitch / step) * step;
      const from = Math.max(0, first - OVERSCAN), to = first + Math.ceil(scroller.clientHeight / pitch) + OVERSCAN + step;
      setNear((n) => (n.from === from && n.to === to && n.pitch === pitch ? n : { from, to, pitch }));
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
  return near;
}
