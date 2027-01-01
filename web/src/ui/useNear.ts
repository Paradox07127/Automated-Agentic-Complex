import { useEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

const NEAR = '400px 0px';
const rowsOf = new Map<Element, { near: RefObject<boolean>; setNear: (near: boolean) => void }>();
let watch: IntersectionObserver | undefined;

/** The observer tells of the rows a jump shows only after the frame that shows them: these are drawn in the frame of the scroll itself. */
function jumped() {
  const empty = [...rowsOf].filter(([el, row]) => {
    if (row.near.current) return false;
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
  });
  if (empty.length > 0) flushSync(() => empty.forEach(([, row]) => row.setNear(true)));
}

/** Whether the row is in view or near it; under another tab it stays as it was. */
export function useNear(first: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(first);
  const now = useRef(near);
  now.current = near;
  useEffect(() => {
    const el = ref.current!;
    if (!watch) {
      watch = new IntersectionObserver((seen) => {
        for (const e of seen) if (e.boundingClientRect.height > 0) rowsOf.get(e.target)?.setNear(e.isIntersecting);
      }, { rootMargin: NEAR, scrollMargin: NEAR });
      document.addEventListener('scroll', jumped, { capture: true, passive: true });
    }
    rowsOf.set(el, { near: now, setNear });
    watch.observe(el);
    return () => {
      watch!.unobserve(el);
      rowsOf.delete(el);
    };
  }, []);
  return { ref, near };
}
