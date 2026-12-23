import { useEffect, useRef, useState } from 'react';
import { getBridge, type DesktopState } from '../../../bridge';
import { setRunningPlugins } from '../../../shell/plugins';


/** Equal as data: every push brings new objects, so the same values come in a new object. */
export const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/** All but her voice's playback, which only the bubble reads. */
export const unvoiced = (s: DesktopState | null) => s && { ...s, playback: undefined };

/** The desktop state native pushes (`desktop.onState`), null before the first, as `select` reads it: a push that leaves
 *  that equal renders nothing. */
export function useDesktopState<T>(select: (s: DesktopState | null) => T): T {
  const pick = useRef(select);
  pick.current = select;
  const [picked, setPicked] = useState(() => select(null));
  // Compared here, not in a state updater: an updater that returns the old value still renders the page once.
  const last = useRef(picked);
  useEffect(
    () =>
      getBridge().desktop.onState((s) => {
        setRunningPlugins(s.plugins);
        const next = pick.current(s);
        if (same(last.current, next)) return;
        last.current = next;
        setPicked(() => next);
      }),
    [],
  );
  return picked;
}
