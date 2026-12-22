import { useEffect, useRef, useState } from 'react';
import { getBridge, type DesktopAnchor } from '../../../bridge';

/** The same value, or a plain object with the same values. */
function same<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.is(a[k as keyof T], b[k as keyof T]));
}

/** Where native placed this panel, as `select` reads it: a push that leaves that the same renders nothing. Subscribing on
 *  mount is also how native learns the page is alive. */
export function useAnchor(): DesktopAnchor | null;
export function useAnchor<T>(select: (a: DesktopAnchor | null) => T): T;
export function useAnchor<T>(select: (a: DesktopAnchor | null) => T = (a) => a as T): T {
  const pick = useRef(select);
  pick.current = select;
  const [picked, setPicked] = useState(() => select(null));
  // Compared here, not in a state updater: an updater that returns the old value still renders the page once.
  const last = useRef(picked);
  useEffect(
    () =>
      getBridge().window.onAnchor((a) => {
        const next = pick.current(a);
        if (same(last.current, next)) return;
        last.current = next;
        setPicked(next);
      }),
    [],
  );
  return picked;
}
