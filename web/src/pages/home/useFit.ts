import { useLayoutEffect, useRef, useState } from 'react';

/** Scale that fits a `w`×`h` stage inside the box, `pad` px clear on each side, never below `min`; 1 until measured. */
export function useFit<T extends HTMLElement>(w: number, h: number, pad: number, min: number) {
  const ref = useRef<T>(null);
  const [k, setK] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const s = Math.min((el.clientWidth - 2 * pad) / w, (el.clientHeight - 2 * pad) / h);
      if (s <= 0) return;
      setK(Math.max(Math.round(s * 1000) / 1000, min));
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
  }, [w, h, pad, min]);
  return [ref, k] as const;
}
