// The fake bridge's `dances.*`: the shelf in memory, played without a clock, so that no dance ends by itself.
import { changedShelf, danceUndo, EMPTY_SHELF, type DanceShelf, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import type { AgenticComplexBridge } from '../protocol';

export function fakeDances(): AgenticComplexBridge['dances'] {
  let shelf: DanceShelf = EMPTY_SHELF, now: string | null = null, stopped: string | null = null, left: number | null = null;
  const played: Record<string, number> = {}, watchers = new Set<(s: DancesState) => void>();
  const state = (): DancesState => ({ ...structuredClone(shelf), played: { ...played }, now, resume: now === null && stopped !== null && shelf.queue.includes(stopped) ? stopped : null,
    coming: null, startsAt: null, left, sides: { previous: now !== null && shelf.queue.length > 1, next: now !== null && shelf.queue.length > 1 }, refused: null, library: 0 });
  const tell = () => watchers.forEach((cb) => cb(state()));
  const start = (id: string) => {
    now = stopped = id;
    played[id] = Date.now();
    tell();
  };
  return {
    get: async () => state(),
    onChange: (cb) => {
      watchers.add(cb);
      queueMicrotask(() => watchers.has(cb) && cb(state()));
      return () => void watchers.delete(cb);
    },
    change: async (change) => {
      if (change.op === 'left') left = change.count;
      const before = shelf;
      shelf = changedShelf(shelf, change, now);
      tell();
      return danceUndo(before, shelf);
    },
    play: async (o = {}) => {
      if (!('resume' in o) && o.ids) shelf = { ...shelf, queue: [...new Set(o.ids)], from: o.from ?? null };
      const { queue, loop } = shelf;
      const id = 'resume' in o ? state().resume : o.start ?? queue[loop === 'shuffle' ? Math.floor(Math.random() * queue.length) : 0];
      if (id == null || !queue.includes(id)) return { ok: false, reason: 'empty' };
      start(id);
      return { ok: true };
    },
    skip: async (by) => {
      if (now === null || shelf.queue.length < 2) return false;
      start(shelf.queue[(shelf.queue.indexOf(now) + by + shelf.queue.length) % shelf.queue.length]!);
      return true;
    },
    stop: async () => {
      now = left = null;
      tell();
    },
  };
}
