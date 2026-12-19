// 片段库: the stances, the clips by where they came from, and the triggers, searched and filtered. MMD dances stay out:
// they play on the dance page only.
import i18next from '../../../i18n';
import type { GraphIndex } from './chainPath';
import { baseLabel } from './chainPath';
import { shortName, type GraphClip, type MotionGraph } from './graph';
import { triggerName } from './layout';
import type { Pool } from './pools';

export type LibraryFilter = 'all' | 'pose' | 'clip' | 'trigger';
export type LibraryGroup = 'pose' | 'game' | 'imported' | 'generated' | 'trigger';

export interface LibraryItem {
  /** A clip name, or `pool:<key>` for a trigger. */
  id: string;
  group: LibraryGroup;
  name: string;
  clip?: GraphClip;
  /** A chain of more than one segment listed by its first clip: how many it has. */
  segs?: number;
  pool?: Pool;
}

const GROUPS: LibraryGroup[] = ['pose', 'game', 'imported', 'generated', 'trigger'];
const OF_FILTER: Record<LibraryFilter, LibraryGroup[]> = {
  all: GROUPS,
  pose: ['pose'],
  clip: ['game', 'imported', 'generated'],
  trigger: ['trigger'],
};

/** An imported MMD dance: import_vmd names its clip `imported_vmd_…` and its action `mmd_…`. */
export const isDance = (c: GraphClip) => c.name.startsWith('imported_vmd_') || c.uses.some((u) => u.type === 'action' && !!u.key?.startsWith('mmd_'));

/** The graph makes every clip nothing reaches a chain of its own, so a dance is one too: the editor leaves it out. */
export const danceChain = (g: MotionGraph, key: string) => g.clips.some((c) => c.name === key && isDance(c));

export function libraryItems(g: MotionGraph, ix: GraphIndex, pools: Pool[], groupTitle: (id: string) => string): LibraryItem[] {
  const named = (c: GraphClip) => c.uses.find((u) => u.type === 'action' && u.name)?.name ?? shortName(c.name);
  // A chain's later segments go with its first clip: the library lists the chain once.
  const later = new Set(Object.entries(g.chains).flatMap(([key, segs]) => segs.map((s) => s.clip).filter((c) => c !== key)));
  const clips = g.clips.filter((c) => !isDance(c) && !ix.bases.has(c.name) && !(later.has(c.name) && !g.chains[c.name]));
  return [
    ...[...ix.bases.values()].map((b): LibraryItem => ({ id: b.clip, group: 'pose', name: baseLabel(b), clip: ix.clips.get(b.clip)! })),
    ...clips.map((c): LibraryItem => {
      const segs = (g.chains[c.name] ?? []).filter((s) => !ix.bases.has(s.clip)).length;
      const group = c.origin === 'imported' ? 'imported' : c.origin === 'generated' ? 'generated' : 'game';
      return segs > 1
        ? { id: c.name, group, name: i18next.t('motions:graph.chainItem', { name: named(c), count: segs }), clip: c, segs }
        : { id: c.name, group, name: named(c), clip: c };
    }),
    ...pools.map((p): LibraryItem => ({ id: `pool:${p.key}`, group: 'trigger', name: triggerName(p, groupTitle), pool: p })),
  ];
}

/** The items of `filter` whose name or clip holds `query` (any case), by group in library order. */
export function filterLibrary(items: LibraryItem[], filter: LibraryFilter, query: string): Array<{ group: LibraryGroup; items: LibraryItem[] }> {
  const q = query.trim().toLowerCase();
  const hit = (x: LibraryItem) => q === '' || x.name.toLowerCase().includes(q) || x.id.toLowerCase().includes(q);
  return OF_FILTER[filter].map((group) => ({ group, items: items.filter((x) => x.group === group && hit(x)) })).filter((x) => x.items.length > 0);
}
