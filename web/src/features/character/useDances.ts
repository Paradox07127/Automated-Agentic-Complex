import { useEffect, useRef, useState } from 'react';
import type { DanceList, DancesChange, DanceShelf, DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge } from '../../bridge';

type Kept = Pick<DanceShelf, 'queue' | 'from' | 'favorites' | 'lists'>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const kept = ({ queue, from, favorites, lists }: DanceShelf): Kept => ({ queue, from, favorites, lists });

/** `now` without what made `after` of `before`; what came later stays. */
function idsBack(before: string[], after: string[], now: string[]): string[] {
  if (same(now, after)) return before;
  const back = now.filter((id) => before.includes(id) || !after.includes(id));
  before.forEach((id, i) => {
    if (after.includes(id) || back.includes(id)) return;
    // To its place after the nearest one before it that is there.
    back.splice(back.indexOf(before.slice(0, i).findLast((b) => back.includes(b)) ?? '') + 1, 0, id);
  });
  return back;
}

function shelfBack(before: Kept, after: Kept, now: Kept): Kept {
  const of = (lists: DanceList[], id: string) => lists.find((l) => l.id === id), ids = (lists: DanceList[]) => lists.map((l) => l.id);
  return {
    queue: idsBack(before.queue, after.queue, now.queue),
    from: now.from === after.from ? before.from : now.from,
    favorites: idsBack(before.favorites, after.favorites, now.favorites),
    lists: idsBack(ids(before.lists), ids(after.lists), ids(now.lists)).map((id) => {
      const was = of(before.lists, id), made = of(after.lists, id), l = of(now.lists, id);
      if (!was || !made || !l) return l ?? was!;
      return { id, name: l.name === made.name ? was.name : l.name, items: idsBack(was.items, made.items, l.items) };
    }),
  };
}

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
  const last = useRef<Promise<unknown>>(Promise.resolve());
  /** One change of this window after another, so that each knows what it changed. */
  const turn = <T,>(run: () => Promise<T>): Promise<T> => {
    const mine = last.current.then(run);
    last.current = mine.catch(() => {});
    return mine;
  };
  const change: Dances['change'] = (c) => turn(async () => {
    const { dances } = getBridge(), before = kept(await dances.get()), after = kept(await dances.change(c));
    if (same(before, after)) return null;
    return () => turn(async () => dances.change({ op: 'restore', shelf: shelfBack(before, after, kept(await dances.get())) }));
  });
  return { state, error, change };
}
