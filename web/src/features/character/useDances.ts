import { useEffect, useRef, useState } from 'react';
import { changedShelf, type DanceList, type DancesChange, type DanceShelf, type DancesPlay, type DancesPlayResult, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { getBridge } from '../../bridge';

type Kept = Pick<DanceShelf, 'queue' | 'from' | 'favorites' | 'lists'>;
const NOT_KEPT: ReadonlySet<DancesChange['op']> = new Set(['loop', 'speed', 'countIn', 'left', 'look', 'view']);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const kept = ({ queue, from, favorites, lists }: DanceShelf): Kept => ({ queue, from, favorites, lists });

/** `now` without what made `after` of `before`; what came later stays. */
function idsBack(before: string[], after: string[], now: string[]): string[] {
  const unmoved = same(now.filter((id) => after.includes(id)), after.filter((id) => now.includes(id)));
  const back = unmoved ? before.filter((id) => now.includes(id) || !after.includes(id)) : now.filter((id) => before.includes(id) || !after.includes(id));
  const rest = unmoved ? now : before;
  rest.forEach((id, i) => {
    if (after.includes(id) || back.includes(id)) return;
    // To its place after the nearest one before it that is there.
    back.splice(back.indexOf(rest.slice(0, i).findLast((b) => back.includes(b)) ?? '') + 1, 0, id);
  });
  return back;
}

function shelfBack(before: Kept, after: Kept, now: Kept): Kept {
  const of = (lists: DanceList[], id: string) => lists.find((l) => l.id === id), ids = (lists: DanceList[]) => lists.map((l) => l.id);
  // A queue from elsewhere is another queue.
  const sameQueue = now.from === after.from;
  // A list this change made goes again only while it is as it was made.
  const made = ids(after.lists.filter((l) => of(before.lists, l.id) || same(l, of(now.lists, l.id))));
  return {
    queue: sameQueue ? idsBack(before.queue, after.queue, now.queue) : now.queue,
    from: sameQueue ? before.from : now.from,
    favorites: idsBack(before.favorites, after.favorites, now.favorites),
    lists: idsBack(ids(before.lists), made, ids(now.lists)).map((id) => {
      const was = of(before.lists, id), then = of(after.lists, id), l = of(now.lists, id);
      if (!was || !then || !l) return l ?? was!;
      return { id, name: l.name === then.name ? was.name : l.name, items: idsBack(was.items, then.items, l.items) };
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
  /** After the changes asked for before it, which would otherwise be made to the queue it starts. Null when a later play or `callOffPlay` came first. */
  play(o: DancesPlay): Promise<DancesPlayResult | null>;
}

let plays = 0;
/** For a stop: the shell cannot end a play of this window that still waits for a change. */
export const callOffPlay = () => void (plays += 1);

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
  const last = useRef<Promise<unknown>>(Promise.resolve());
  /** One change of this window after another, so that each knows what it changed. */
  const turn = <T,>(run: () => Promise<T>): Promise<T> => {
    const mine = last.current.then(run);
    last.current = mine.catch(() => {});
    return mine;
  };
  const change: Dances['change'] = (c) => turn(async () => {
    const { dances } = getBridge();
    if (NOT_KEPT.has(c.op)) {
      await dances.change(c);
      return null;
    }
    const was = await dances.get(), before = kept(was), saved = await dances.change(c);
    // Counted here, so that a change another window saved in between is not this one's; where 下一首播放 puts them only the player knows.
    const after = c.op === 'next' ? { ...before, queue: saved.queue } : kept(changedShelf(was, c, was.now));
    if (same(before, after)) return null;
    return () => turn(async () => {
      const now = kept(await dances.get()), back = shelfBack(before, after, now);
      const shelf = Object.fromEntries(Object.entries(back).filter(([k, v]) => !same(v, now[k as keyof Kept])));
      return dances.change({ op: 'restore', shelf });
    });
  });
  const play: Dances['play'] = (o) => {
    const mine = (plays += 1);
    return turn(async () => (mine === plays ? getBridge().dances.play(o) : null));
  };
  return { state, error, change, play };
}
