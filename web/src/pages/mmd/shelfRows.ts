import type { DanceShelf } from '../../../../protocol/ui-bridge/dances.mts';
import type { MmdEntry } from '../../bridge';
import { motionImportReason } from '../../features/character/labels';

/** Why `character` cannot play the dance; null while nothing is known against it. */
export const notPlayable = (e: MmdEntry, character: string): string | null => (e.failed[character] === undefined ? null : motionImportReason(e.failed[character], undefined));

/** The dances the search keeps. */
export function found(entries: MmdEntry[], query: string): MmdEntry[] {
  const q = query.trim().toLowerCase();
  return q ? entries.filter((e) => [e.title, e.role, e.project].some((x) => x?.toLowerCase().includes(q))) : entries;
}

/** `own` is the order of the list itself, which the library has none of. */
export const SORTS = ['own', 'new', 'name', 'length', 'played'] as const;
export type SortBy = typeof SORTS[number];
export const ONLY = ['all', 'camera', 'noCamera'] as const;
export type Only = typeof ONLY[number];

/** The ids `place` holds (`queue`, `favorites` or a list's id); undefined for `all`. */
export const itemsOf = (shelf: DanceShelf, place: string): string[] | undefined =>
  place === 'queue' ? shelf.queue : place === 'favorites' ? shelf.favorites : shelf.lists.find((l) => l.id === place)?.items;

export function sorted(entries: MmdEntry[], by: SortBy, played: Record<string, number>, language: string): MmdEntry[] {
  if (by === 'own') return entries;
  const names = new Intl.Collator(language, { numeric: true });
  const order: Record<Exclude<SortBy, 'own'>, (a: MmdEntry, b: MmdEntry) => number> = {
    new: (a, b) => b.importedAt - a.importedAt,
    name: (a, b) => names.compare(a.title, b.title),
    length: (a, b) => a.durationS - b.durationS,
    played: (a, b) => (played[b.id] ?? 0) - (played[a.id] ?? 0),
  };
  return [...entries].sort(order[by]);
}

/** The one of `order` that `moved` go before when dropped on `over`, on its later half with `late`: null for the end, undefined where nothing would move. */
export function dropBefore(order: string[], moved: string[], over: string, late: boolean): string | null | undefined {
  const before = order.slice(order.indexOf(over) + (late ? 1 : 0)).find((id) => !moved.includes(id)) ?? null;
  const rest = order.filter((id) => !moved.includes(id));
  rest.splice(before === null ? rest.length : rest.indexOf(before), 0, ...order.filter((id) => moved.includes(id)));
  return rest.every((id, i) => id === order[i]) ? undefined : before;
}
