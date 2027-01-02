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
  const [rev, setRev] = useState(0);
  useEffect(() => {
    if (current === undefined || !getBridge().capabilities.avatar) return;
    return getBridge().feed.subscribe((e) => {
      if (e.event === 'character_stickers') setRev((n) => n + 1);
    }, () => setRev((n) => n + 1));
  }, [current !== undefined]);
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
  }, [current, rev]);
  return list;
}
