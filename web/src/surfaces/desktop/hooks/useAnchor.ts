import { useEffect, useRef, useState } from 'react';
import { getBridge, type DesktopAnchor } from '../../../bridge';
import { same } from './useDesktopState';

/** What `select` reads of where native placed this panel; a push that leaves that the same renders nothing. Subscribing on mount
 *  is also how native learns the page is alive. */
export function useAnchor<T>(select: (a: DesktopAnchor | null) => T): T {
  const [picked, setPicked] = useState(() => select(null));
  // Compared here, not in a state updater: an updater that returns the old value still renders the page once.
  const last = useRef(picked);
  useEffect(
    () =>
      getBridge().window.onAnchor((a) => {
        const next = select(a);
        if (same(last.current, next)) return;
        last.current = next;
        setPicked(next);
      }),
    [],
  );
  return picked;
}
