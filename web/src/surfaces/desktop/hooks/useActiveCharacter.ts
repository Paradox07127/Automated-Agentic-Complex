import { useEffect, useState } from 'react';
import { getBridge, type CharacterEntry } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';

/** The active entry of the character list, read again when the current character changes; null until read and without one. */
export function useActiveCharacter(): CharacterEntry | null {
  const current = useRuntimeSnapshot()[0]?.character.current;
  const [active, setActive] = useState<CharacterEntry | null>(null);
  useEffect(() => {
    if (current === undefined || !getBridge().capabilities.avatar) return;
    let alive = true;
    getBridge().character.list().then(
      (list) => alive && setActive(list.find((c) => c.active) ?? null),
      (e: unknown) => console.error('character list failed', e),
    );
    return () => {
      alive = false;
    };
  }, [current]);
  return active;
}
