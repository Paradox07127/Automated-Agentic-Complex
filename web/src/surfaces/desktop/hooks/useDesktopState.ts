import { useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type DesktopState, type ProcessState, type ProcessStateText, type RuntimeProcess, type RuntimeSnapshot } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';
import { setRunningPlugins } from '../../../shell/plugins';

function pip(p: RuntimeProcess): ProcessState {
  const state: ProcessStateText =
    p.state === 'backoff' ? `backoff(${p.backoff ?? 0})` : p.state === 'failed' ? `failed(${p.reason})` : p.state === 'port_in_use' ? 'portInUse' : p.state;
  return { state, pid: p.pid, backoff: p.backoff };
}

/** `tts`: the voice state from `app.runtime`; absent without one. */
type ShownDesktopState = DesktopState & { tts?: RuntimeSnapshot['tts']['state'] };

/** The snapshot carries ids only; the name is the one desktop.onState lists for that id, else the id, as native does. */
function withRuntime(s: DesktopState, r: RuntimeSnapshot): ShownDesktopState {
  const id = r.character.current;
  return {
    ...s,
    // null: no switch has reported a character yet, so desktop.onState's stays.
    character: id == null ? s.character : { id, name: [s.character, ...s.characters].find((c) => c?.id === id)?.name ?? id },
    pips: { ...s.pips, agentd: pip(r.processes.agentd), avatar: pip(r.processes.avatar) },
    tts: r.tts.state,
  };
}

const shown = (s: DesktopState | null, r: RuntimeSnapshot | null) => (s && r ? withRuntime(s, r) : s);

/** Equal as data: every push brings new objects, so the same values come in a new object. */
const same = (a: unknown, b: unknown) => Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);

/** All but her voice's playback, which only the bubble reads. */
export const unvoiced = (s: ShownDesktopState | null) => s && { ...s, playback: undefined };

/** The desktop state native pushes (`desktop.onState`), with the character, the agentd/avatar pips and the voice state from
 *  `app.runtime`, as `select` reads it: a push that leaves that equal renders nothing. */
export function useDesktopState(): ShownDesktopState | null;
export function useDesktopState<T>(select: (s: ShownDesktopState | null) => T): T;
export function useDesktopState<T>(select: (s: ShownDesktopState | null) => T = (s) => s as T): T {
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
        if (same(last.current, next)) return;
        last.current = next;
        setState(s);
      }),
    [],
  );
  return picked;
}
