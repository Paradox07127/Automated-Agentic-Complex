import { useEffect, useState } from 'react';
import type { DancesChange, DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge } from '../../bridge';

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
    let live = true;
    const off = dances.onChange((s) => {
      setState(s);
      setError(null);
    });
    dances.get().catch((e: unknown) => live && setError(e));
    return () => {
      live = false;
      off();
      setState(null);
      setError(null);
    };
  }, [on]);
  const change: Dances['change'] = async (c) => {
    const { dances } = getBridge(), undo = await dances.change(c);
    return undo && (() => dances.change(undo));
  };
  return { state, error, change };
}
