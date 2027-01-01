// What the user keeps of the dances: the queue that plays, 收藏 and lists of their own, and the one rule for each change of them, which the
// shell applies and the browser's stand-in shares.

/** What follows a dance of the queue: `single` ends with it, `off` ends with the queue, `one` repeats it, `shuffle` plays each once a round in a
 *  random order, round after round. */
export const DANCE_LOOPS = ['single', 'off', 'all', 'one', 'shuffle'] as const;
export type DanceLoop = typeof DANCE_LOOPS[number];

/** A list of the user's own; `items` are dance ids, each once. */
export interface DanceList { id: string; name: string; items: string[] }

/** The picture settings a dance can have of its own, by their rows in `protocol/settings/settings.json`. */
export const DANCE_LOOK = ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.glow', 'rnd.line', 'rnd.lineWidth', 'rnd.outline', 'rnd.ground', 'rnd.selfShadow',
  'rnd.grading', 'rnd.filter'] as const;
/** Values of some of them. */
export type DanceLook = Partial<Record<typeof DANCE_LOOK[number], boolean | number | string>>;

/** How much of her the camera that goes with her shows: all of her, down to her thighs, or her face. */
export const DANCE_SHOTS = ['full', 'half', 'close'] as const;
export type DanceShot = typeof DANCE_SHOTS[number];
/** Degrees of that camera's vertical FOV. */
export const DANCE_FOV = { min: 15, max: 60, rest: 30 } as const;
/** A place that camera sees her from, as `PreviewView` has it; `aspect` is that of the picture `zoom` and `pan` were made in. */
export interface DanceView { shot: DanceShot; fov: number; turn: number; tilt: number; zoom: number; pan: [number, number]; aspect: number }

/** Ids of dances no longer in the library stay in place, for `mmd.restore`; the pages leave them out. */
export interface DanceShelf {
  /** Each once. */
  queue: string[];
  /** Where the queue was played from: `all`, `favorites` or a list's id; null for none, or once that list is deleted. */
  from: string | null;
  loop: DanceLoop;
  speed: number;
  /** Seconds counted down on the desktop before a dance begins there; 0 for none. */
  countIn: number;
  favorites: string[];
  lists: DanceList[];
  /** The dances with a look of their own, over the user's picture settings while she does them. */
  looks: Record<string, DanceLook>;
  /** The dances with a place they are first seen from, while she is not seen through the camera they have. */
  views: Record<string, DanceView>;
}

/** `dances.get` and `dances.onChange`. */
export interface DancesState extends DanceShelf {
  /** When each was last played on the desktop, in epoch milliseconds; those never played are left out. */
  played: Record<string, number>;
  /** The dance of the queue on the desktop; null while the queue does not play. */
  now: string | null;
  /** The dance the queue stopped at before its end, while it is still in it; null while it plays. */
  resume: string | null;
  /** The dance of the queue that comes next to the desktop, while it is made or counted in; null once it plays. */
  coming: string | null;
  /** When the dance counted in begins, in epoch milliseconds. */
  startsAt: number | null;
  /** The dances until the queue stops, with the one that plays; null for no end. */
  left: number | null;
  /** Whether the queue has a dance on either side of the one that plays. */
  sides: { previous: boolean; next: boolean };
  /** The dance her renderer did not take, and its reason; null once another is sent. */
  refused: { id: string; reason: string } | null;
  /** Goes up with each change of the library. */
  library: number;
}

export const COUNT_IN_MAX = 10;
export const LEFT_MAX = 20;

/** One change. `in`, `to` and `from` name `queue`, `favorites` or a list's id; `before` null is the end. */
export type DancesChange =
  /** At the end, without those already there. */
  | { op: 'add'; to: string; ids: string[] }
  | { op: 'remove'; from: string; ids: string[] }
  /** In the order they have there. */
  | { op: 'move'; in: string; ids: string[]; before: string | null }
  /** Into the queue after the dance playing, or first while none plays; the one playing stays. */
  | { op: 'next'; ids: string[] }
  /** `id` is the page's own, new. */
  | { op: 'create'; id: string; name: string; ids: string[]; before?: string | null }
  | { op: 'rename'; list: string; name: string }
  | { op: 'delete'; list: string }
  /** The list's own place among the lists. */
  | { op: 'order'; list: string; before: string | null }
  | { op: 'loop'; loop: DanceLoop }
  /** Of the dances after the one playing. */
  | { op: 'speed'; speed: number }
  | { op: 'countIn'; seconds: number }
  | { op: 'left'; count: number | null }
  /** null: as any other dance. */
  | { op: 'look'; id: string; look: DanceLook | null }
  | { op: 'view'; id: string; view: DanceView | null }
  /** Undo: puts these back as they were. */
  | { op: 'restore'; shelf: Partial<Pick<DanceShelf, 'queue' | 'from' | 'favorites' | 'lists'>> };

/** `dances.play`: `ids` become the queue, `from` its source, and it starts at `start`, or without one at the first, any when shuffled; without `ids`
 *  the queue as it is starts there. `resume` goes on from the dance it stopped at. */
export type DancesPlay = { ids?: string[]; from?: string | null; start?: string } | { resume: true };

/** `empty`: nothing in the queue that she can play. `not_started`: the avatar took nothing. */
export type DancesPlayResult = { ok: true } | { ok: false; reason: 'empty' | 'not_started' };

export const EMPTY_SHELF: DanceShelf = { queue: [], from: null, loop: 'all', speed: 1, countIn: 0, favorites: [], lists: [], looks: {}, views: {} };
/** With no dance on the desktop. */
export const EMPTY_DANCES: DancesState = { ...EMPTY_SHELF, played: {}, now: null, resume: null, coming: null, startsAt: null, left: null, sides: { previous: false, next: false }, refused: null, library: 0 };

const placed = <T,>(all: readonly T[], moved: readonly T[], at: number): T[] => [...all.slice(0, at), ...moved, ...all.slice(at)];

const kept = <T,>(all: Record<string, T>, id: string, value: T | null): Record<string, T> =>
  ({ ...Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)), ...(value !== null && { [id]: value }) });

const sameItems = (a: string[], b: string[]) => a === b || (a.length === b.length && a.every((id, i) => id === b[i]));

/** The shelf after `change`; the same object when it changes nothing. `now` is the dance of the queue that plays, `following` the one after its
 *  place when it was taken out of the queue. */
export function changedShelf(shelf: DanceShelf, change: DancesChange, now: string | null, following: string | null = null): DanceShelf {
  const itemsOf = (place: string) => place === 'queue' ? shelf.queue : place === 'favorites' ? shelf.favorites : shelf.lists.find((l) => l.id === place)?.items;
  const put = (place: string, items: string[]): DanceShelf => place === 'queue' ? { ...shelf, queue: items, from: items.length > 0 ? shelf.from : null } : place === 'favorites' ? { ...shelf, favorites: items }
    : { ...shelf, lists: shelf.lists.map((l) => (l.id === place ? { ...l, items } : l)) };
  /** `moved` before `before`, which is not one of them, or at the end. */
  const before = <T,>(rest: readonly T[], moved: readonly T[], at: number) => placed(rest, moved, at < 0 ? rest.length : at);
  switch (change.op) {
    case 'add': {
      const items = itemsOf(change.to), fresh = items && [...new Set(change.ids)].filter((id) => !items.includes(id));
      return fresh?.length ? put(change.to, [...items!, ...fresh]) : shelf;
    }
    case 'remove': {
      const items = itemsOf(change.from);
      return items?.some((id) => change.ids.includes(id)) ? put(change.from, items.filter((id) => !change.ids.includes(id))) : shelf;
    }
    case 'move': {
      const items = itemsOf(change.in);
      if (!items || (change.before !== null && change.ids.includes(change.before))) return shelf;
      const rest = items.filter((id) => !change.ids.includes(id));
      const moved = before(rest, items.filter((id) => change.ids.includes(id)), change.before === null ? -1 : rest.indexOf(change.before));
      return sameItems(items, moved) ? shelf : put(change.in, moved);
    }
    case 'next': {
      const ids = [...new Set(change.ids)].filter((id) => id !== now), rest = shelf.queue.filter((id) => !ids.includes(id));
      const queue = now === null ? [...ids, ...rest] : rest.includes(now) ? placed(rest, ids, rest.indexOf(now) + 1)
        : before(rest, ids, following === null ? -1 : rest.indexOf(following));
      return sameItems(shelf.queue, queue) ? shelf : { ...shelf, queue };
    }
    case 'create': {
      if (shelf.lists.some((l) => l.id === change.id)) return shelf;
      const at = change.before == null ? -1 : shelf.lists.findIndex((l) => l.id === change.before);
      return { ...shelf, lists: before(shelf.lists, [{ id: change.id, name: change.name, items: [...new Set(change.ids)] }], at) };
    }
    case 'rename': return !shelf.lists.some((l) => l.id === change.list && l.name !== change.name) ? shelf
      : { ...shelf, lists: shelf.lists.map((l) => (l.id === change.list ? { ...l, name: change.name } : l)) };
    case 'delete': return shelf.from !== change.list && !shelf.lists.some((l) => l.id === change.list) ? shelf
      : { ...shelf, lists: shelf.lists.filter((l) => l.id !== change.list), from: shelf.from === change.list ? null : shelf.from };
    case 'order': {
      const list = shelf.lists.find((l) => l.id === change.list);
      if (!list || change.before === change.list) return shelf;
      const rest = shelf.lists.filter((l) => l !== list);
      const lists = before(rest, [list], change.before === null ? -1 : rest.findIndex((l) => l.id === change.before));
      return lists.every((l, i) => l === shelf.lists[i]) ? shelf : { ...shelf, lists };
    }
    case 'loop': return change.loop === shelf.loop ? shelf : { ...shelf, loop: change.loop };
    case 'speed': return change.speed === shelf.speed ? shelf : { ...shelf, speed: change.speed };
    case 'countIn': return change.seconds === shelf.countIn ? shelf : { ...shelf, countIn: change.seconds };
    case 'look': return change.look === null && !(change.id in shelf.looks) ? shelf : { ...shelf, looks: kept(shelf.looks, change.id, change.look) };
    case 'view': return change.view === null && !(change.id in shelf.views) ? shelf : { ...shelf, views: kept(shelf.views, change.id, change.view) };
    // The player's own: no show after this one has it.
    case 'left': return shelf;
    case 'restore': {
      const restored = { ...shelf, ...change.shelf };
      if (restored.from !== 'all' && restored.from !== 'favorites' && !restored.lists.some((l) => l.id === restored.from)) restored.from = null;
      if (restored.from !== shelf.from || !sameItems(restored.queue, shelf.queue) || !sameItems(restored.favorites, shelf.favorites)) return restored;
      const { lists } = restored;
      return lists.length === shelf.lists.length && lists.every((l, i) => {
        const old = shelf.lists[i]!;
        return l.id === old.id && l.name === old.name && sameItems(l.items, old.items);
      }) ? shelf : restored;
    }
  }
}
