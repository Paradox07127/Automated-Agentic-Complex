import { useCallback, useEffect, useRef, useState } from 'react';
import { getBridge, type PointerState, type Unsubscribe } from '../../../bridge';

const hovers = new Set<(p: PointerState) => void>();
let stopPointer: Unsubscribe | null = null;
let lastPointer: PointerState | null = null;

/**
 * One native pointer subscription for every hover on the page: the shell sends a copy of each push per subscription.
 * A hover that joins later gets the last push, as the shell gives a new subscriber.
 */
function onPointer(cb: (p: PointerState) => void): Unsubscribe {
  hovers.add(cb);
  if (stopPointer && lastPointer) cb(lastPointer);
  stopPointer ??= getBridge().window.onPointer((p) => {
    lastPointer = p;
    hovers.forEach((h) => h(p));
  });
  return () => {
    hovers.delete(cb);
    if (hovers.size || !stopPointer) return;
    stopPointer();
    stopPointer = null;
    lastPointer = null;
  };
}

/**
 * Hover for timers that pause under the pointer (life line, delivery 20 s). A non-key panel gets no mouse events,
 * so the native pointer push is hit-tested too.
 */
export function useHover<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [mouse, setMouse] = useState(false);
  const [pointer, setPointer] = useState(false);
  // An element that goes from under the mouse sends no mouseleave.
  const attach = useCallback((el: T | null) => {
    ref.current = el;
    if (!el) {
      setMouse(false);
      setPointer(false);
    }
  }, []);

  useEffect(
    () =>
      onPointer((p) => {
        const r = ref.current?.getBoundingClientRect();
        const inside = !!r && p.inside && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
        setPointer(inside);
        if (!inside) setMouse(false);
      }),
    [],
  );

  return {
    ref,
    attach,
    hovered: mouse || pointer,
    handlers: { onMouseEnter: () => setMouse(true), onMouseLeave: () => setMouse(false) },
  };
}
