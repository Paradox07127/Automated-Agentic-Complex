import { useEffect, useState } from 'react';
import type { DancesChange, DanceShelf, DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge } from '../../bridge';

const PARTS = ['queue', 'from', 'favorites', 'lists'] as const satisfies readonly (keyof DanceShelf)[];

export interface Dances {
  /** Null until read. */
  state: DancesState | null;
  /** Why it was not read. */
  error: unknown;
  /** Resolves with what takes the change back; null when it changed nothing that undo covers. Rejects when it was not saved. */
  change(change: DancesChange): Promise<(() => Promise<unknown>) | null>;
}

/** The queue, 收藏 and the user's lists as every window has them; nothing is read while `on` is false. */
export function useDances(on: boolean): Dances {
  const [state, setState] = useState<DancesState | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!on) return;
    const { dances } = getBridge();
    dances.get().then(() => setError(null), setError);
    const off = dances.onChange(setState);
    return () => {
      off();
      setState(null);
    };
  }, [on]);
  const change: Dances['change'] = async (c) => {
    const { dances } = getBridge(), before = await dances.get(), after = await dances.change(c);
    const parts = PARTS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
    if (parts.length === 0) return null;
    return () => dances.change({ op: 'restore', shelf: Object.fromEntries(parts.map((k) => [k, before[k]])) });
  };
  return { state, error, change };
}
