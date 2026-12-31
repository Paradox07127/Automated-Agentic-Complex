import { useEffect, useState } from 'react';
import { getBridge, type CharacterEntry } from '../../bridge';
import type { RuntimeProcess, RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { useRoster } from '../../data/roster';
import { renderedCharacter, useRuntimeSnapshot } from '../../data/runtimeSnapshot';

interface HostCharacter {
  /** The character the shell and agentd agree on; null until known. */
  current: string | null;
  /** The character her renderer shows; null while none runs or before its hello. */
  shown: string | null;
  known: boolean;
  switching: boolean;
  /** The avatar process as the runtime last reported it; null until known. */
  avatar: RuntimeProcess | null;
}

export const RUNTIME_DOWN: ReadonlySet<string> = new Set(['stopped', 'backoff', 'port_in_use', 'failed']);

const UNKNOWN: HostCharacter = { current: null, shown: null, known: false, switching: false, avatar: null };

export function useHostCharacter(): HostCharacter & { confirm: (id: string) => void } {
  const snapshot = useRuntimeSnapshot();
  // A confirmed switch holds until a snapshot newer than the one it was made over.
  const [confirmed, setConfirmed] = useState<{ id: string; over: RuntimeSnapshot | null } | null>(null);
  const host: HostCharacter = snapshot ? { current: snapshot.character.current, shown: renderedCharacter(snapshot), known: true, switching: snapshot.character.switching, avatar: snapshot.processes.avatar } : UNKNOWN;
  const confirm = (id: string) => setConfirmed({ id, over: snapshot });
  return { ...host, ...(confirmed && confirmed.over === snapshot ? { current: confirmed.id, known: true } : {}), confirm };
}

export const currentOf = (roster: CharacterEntry[] | undefined, host: string | null) => roster?.find((c) => c.id === host) ?? roster?.find((c) => c.active) ?? roster?.[0];

/** Why a restart cannot bring her: there is no character to draw (`none`), she has no model, or the user hid her. Hidden stays set
 *  in the first two, where showing her does nothing either. */
export function useOffDesktop(): 'hidden' | 'noModel' | 'none' | null {
  const snapshot = useRuntimeSnapshot(), roster = useRoster().data;
  if (!snapshot) return null;
  const id = snapshot.character.current ?? snapshot.avatar.character;
  if (id === null) return 'none';
  if (roster?.find((c) => c.id === id)?.renderEnabled === false) return 'noModel';
  return snapshot.visibility.hidden ? 'hidden' : null;
}

/** Whether she shows a model of the user's drawn with the app's own shaders and light, not a game character's: hers, or the one she wears as `look`. */
export function drawnPlain(of: CharacterEntry | undefined, look: string | null): boolean {
  const worn = of?.appearances.find((a) => a.ownModel && a.id === look), origin = worn ? worn.origin : of?.origin;
  return origin !== undefined && origin.base === undefined;
}

/** The dances being made that a play or the preview waits for: 0–1 of each by its id. */
export function useMmdBakes(on: boolean): Record<string, number> {
  const [bakes, setBakes] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!on) return;
    return getBridge().mmd.onBake((list) => setBakes(Object.fromEntries(list.map((b) => [b.id, b.fraction]))));
  }, [on]);
  return bakes;
}
