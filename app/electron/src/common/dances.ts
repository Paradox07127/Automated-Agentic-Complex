// The shared dance shelf at the config.json and page boundaries.
import { COUNT_IN_MAX, DANCE_LOOPS, EMPTY_SHELF, LEFT_MAX, type DanceList, type DancesChange, type DanceShelf, type DancesPlay, type DancesState } from '../../../../protocol/ui-bridge/dances.mts';
import { BridgeFailure } from './bridge.ts';
import { isSpeed, motionID, motionTitle } from './character.ts';
import { finite, isObject, oneOf } from './json.ts';

export interface SavedDances { shelf: DanceShelf; played: DancesState['played'] }

const isCountIn = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= COUNT_IN_MAX;
const validId = (v: unknown): v is string => motionID(v) !== null;
const savedIds = (v: unknown): string[] => Array.isArray(v) ? [...new Set(v.filter(validId))] : [];

export function savedDances(config: Record<string, unknown>): SavedDances {
  const q = isObject(config.motion_playlist) ? config.motion_playlist : {};
  const own = isObject(config.dance_lists) ? config.dance_lists : {};
  const lists: DanceList[] = [];
  if (Array.isArray(own.lists)) for (const list of own.lists) {
    if (!isObject(list)) continue;
    const id = motionID(list.id), { name } = list;
    if (id && typeof name === 'string') lists.push({ id, name, items: savedIds(list.items) });
  }
  const played: Record<string, number> = {};
  if (isObject(own.played)) for (const [id, at] of Object.entries(own.played)) {
    if (validId(id) && finite(at)) played[id] = at;
  }
  return { shelf: { queue: savedIds(q.items), from: motionID(q.from), loop: oneOf(DANCE_LOOPS, q.loop) ? q.loop : EMPTY_SHELF.loop,
    speed: isSpeed(q.speed) ? q.speed : EMPTY_SHELF.speed, countIn: isCountIn(q.count_in) ? q.count_in : EMPTY_SHELF.countIn, favorites: savedIds(own.favorites), lists }, played };
}

function invalid(): never { throw new BridgeFailure('invalid_args', 'dance queue or list'); }

const id = (v: unknown): string => motionID(v) ?? invalid();
const optionalId = (v: unknown) => v === null ? null : id(v);
const name = (v: unknown) => motionTitle(v) ?? invalid();
const ids = (v: unknown): string[] => Array.isArray(v) ? v.map(id) : invalid();

export function danceChangeArg(c: unknown): DancesChange {
  if (!isObject(c)) invalid();
  switch (c.op) {
    case 'add': return { op: c.op, to: id(c.to), ids: ids(c.ids) };
    case 'remove': return { op: c.op, from: id(c.from), ids: ids(c.ids) };
    case 'move': return { op: c.op, in: id(c.in), ids: ids(c.ids), before: optionalId(c.before) };
    case 'next': return { op: c.op, ids: ids(c.ids) };
    case 'create': return { op: c.op, id: id(c.id), name: name(c.name), ids: ids(c.ids), before: optionalId(c.before ?? null) };
    case 'rename': return { op: c.op, list: id(c.list), name: name(c.name) };
    case 'delete': return { op: c.op, list: id(c.list) };
    case 'order': return { op: c.op, list: id(c.list), before: optionalId(c.before) };
    case 'loop': return oneOf(DANCE_LOOPS, c.loop) ? { op: c.op, loop: c.loop } : invalid();
    case 'speed': return isSpeed(c.speed) ? { op: c.op, speed: c.speed } : invalid();
    case 'countIn': return isCountIn(c.seconds) ? { op: c.op, seconds: c.seconds } : invalid();
    case 'left': return c.count === null || (Number.isInteger(c.count) && (c.count as number) >= 1 && (c.count as number) <= LEFT_MAX) ? { op: c.op, count: c.count as number | null } : invalid();
    case 'restore': {
      if (!isObject(c.shelf)) invalid();
      const restore: DancesChange = { op: c.op, shelf: {} };
      for (const [key, value] of Object.entries(c.shelf)) {
        if (key === 'queue' || key === 'favorites') restore.shelf[key] = [...new Set(ids(value))];
        else if (key === 'from') restore.shelf.from = optionalId(value);
        else if (key === 'lists' && Array.isArray(value)) {
          restore.shelf.lists = value.map((l) => {
            if (!isObject(l)) invalid();
            return { id: id(l.id), name: name(l.name), items: [...new Set(ids(l.items))] };
          });
        } else invalid();
      }
      return restore;
    }
    default: invalid();
  }
}

export function dancePlayArg(o: unknown = {}): DancesPlay {
  if (!isObject(o)) invalid();
  if ('resume' in o) return o.resume === true && Object.keys(o).length === 1 ? { resume: true } : invalid();
  if (Object.keys(o).some((key) => !['ids', 'from', 'start'].includes(key))) invalid();
  return { ids: o.ids === undefined ? undefined : [...new Set(ids(o.ids))], from: optionalId(o.from ?? null),
    start: o.start === undefined ? undefined : id(o.start) };
}
