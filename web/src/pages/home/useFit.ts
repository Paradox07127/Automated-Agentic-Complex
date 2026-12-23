import { useLayoutEffect, useRef, useState } from 'react';

/** Scale that fits a `w`×`h` stage inside the box, `pad` px clear on each side, never below `min` while that still leaves `edge`
 *  px clear at the left and right and `pad` at the top and bottom; 1 until measured. */
export function useFit<T extends HTMLElement>(w: number, h: number, pad: number, min: number, edge: number) {
  const ref = useRef<T>(null);
  const [k, setK] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const fit = (side: number) => Math.min((el.clientWidth - 2 * side) / w, (el.clientHeight - 2 * pad) / h);
      const s = fit(pad);
      if (s <= 0) return;
      setK(Math.round(Math.max(s, Math.min(min, fit(edge))) * 1000) / 1000);
    };
    measure();
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [w, h, pad, min, edge]);
  return [ref, k] as const;
}
