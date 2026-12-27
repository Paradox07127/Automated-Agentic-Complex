import { useEffect, useState } from 'react';
import { getBridge, type CharacterEntry } from '../../../bridge';
import { useRuntimeSnapshot } from '../../../data/runtimeSnapshot';

/** The active entry of the character list, read again when the current character changes; null until read and without one. */
export function useActiveCharacter(): CharacterEntry | null {
  return useCharacterList().find(c => c.active) ?? null;
}

export function useCharacterList(): CharacterEntry[] {
  const current = useRuntimeSnapshot()?.character.current;
  const [list, setList] = useState<CharacterEntry[]>([]);
  useEffect(() => {
    if (current === undefined || !getBridge().capabilities.avatar) return;
    let alive = true;
    getBridge().character.list().then(
      (entries) => alive && setList(entries),
      (e: unknown) => console.error('character list failed', e),
    );
    return () => {
      alive = false;
    };
  }, [current]);
  return list;
}
