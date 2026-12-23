import { useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type DesktopState, type RuntimeSnapshot } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { setRunningPlugins } from '../../../shell/plugins';

/** With who she is, whether she is hidden, the GPU's load and `tts`, the voice state, from `app.runtime`. */
export type ShownDesktopState = DesktopState & {
  hidden: boolean; gpuLoad: RuntimeSnapshot['avatar']['gpu_load']; character: { id: string; name: string } | null; tts: RuntimeSnapshot['tts']['state'];
};

/** Null until both have come. The snapshot carries ids only; the name is the one desktop.onState lists for that id, else the id. */
function shown(s: DesktopState | null, r: RuntimeSnapshot | null): ShownDesktopState | null {
  if (!s || !r) return null;
  const id = r.character.current ?? r.avatar.character;
  return { ...s, hidden: r.visibility.hidden, gpuLoad: r.avatar.gpu_load, tts: r.tts.state,
    character: id === null ? null : { id, name: s.characters.find((c) => c.id === id)?.name ?? id } };
}

/** Equal as data: every push brings new objects, so the same values come in a new object. */
export const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/** All but her voice's playback, which only the bubble reads. */
export const unvoiced = (s: ShownDesktopState | null) => s && { ...s, playback: undefined };

/** The desktop state native pushes (`desktop.onState`), with her character, visibility and voice state from
 *  `app.runtime`, as `select` reads it: a push that leaves that equal renders nothing. */
export function useDesktopState<T>(select: (s: ShownDesktopState | null) => T): T {
  const pick = useRef(select);
  pick.current = select;
  const [runtime] = useRuntimeSnapshot();
  const latest = useRef(runtime);
  latest.current = runtime;
  const [state, setState] = useState<DesktopState | null>(null);
  const picked = useMemo(() => pick.current(shown(state, runtime)), [state, runtime]);
  // Compared here, not in a state updater: an updater that returns the old value still renders the page once.
  const last = useRef(picked);
  last.current = picked;
  useEffect(
    () =>
      getBridge().desktop.onState((s) => {
        setRunningPlugins(s.plugins);
        const next = pick.current(shown(s, latest.current));
        // Kept until the snapshot comes: this push may be the only one.
        if (latest.current && same(last.current, next)) return;
        last.current = next;
        setState(s);
      }),
    [],
  );
  return picked;
}
