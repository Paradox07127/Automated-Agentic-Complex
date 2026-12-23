// The pools the runtime draws chain starts from, read off the graph's clip uses. Only event pools and idle tiers can be overridden.
import type { MotionPoolEntry } from '../../../bridge';
import type { MotionGroups } from '../../../bridge/motionGroups';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import type { GraphIndex } from './chainPath';
import type { MotionGraph } from './graph';
import { danceChain } from './library';

type PoolKind = 'event' | 'tier' | 'activity' | 'intent' | 'speech';

export interface Pool {
  key: string;
  kind: PoolKind;
  group: string;
  posture: string;
  /** Why it cannot be overridden; null when it can. */
  locked: string | null;
  entries: Array<{ clip: string; weight: number | null }>;
  /** An idle tier's first draw and later draws, in seconds idle (low, high). */
  after_s?: [number, number] | undefined;
  interval_s?: [number, number] | undefined;
  no_repeat?: number | undefined;
}

const KINDS = new Set<string>(['event', 'tier', 'activity', 'intent', 'speech']);
const LOCKED: Record<string, string> = labelTable(['activity', 'intent', 'speech'] as const, (id) => i18next.t(`motions:pool.locked.${id}`));

const editable = (kind: PoolKind, key: string) => kind === 'event' || (kind === 'tier' && /^idle\.t\d+$/.test(key));
/** The weight stored for a motion drawn as often as the pack's weight 1, so that others can be rarer. */
export const NORMAL = 100;
/** A pack's weight as an override stores it. */
export const asWeight = (w: number | null | undefined) => Math.min(100000, Math.max(1, Math.round((w ?? 1) * NORMAL)));
/** The slider's scale: 5 is NORMAL, 1 a tenth of it, 9 ten times it. */
export const OFTEN = { min: 1, normal: 5, max: 9 };
export const oftenOf = (weight: number) => Math.min(OFTEN.max, Math.max(OFTEN.min, Math.round((OFTEN.normal + 4 * Math.log10(weight / NORMAL)) * 10) / 10));
export const weightOf = (often: number) => Math.round(NORMAL * 10 ** ((often - OFTEN.normal) / 4));

/** A stored pool in today's scale, whose smallest weight is 10; one saved with the pack's own numbers has smaller ones. */
export const inScale = (pool: MotionPoolEntry[]): MotionPoolEntry[] => (pool.some((e) => e.weight < 10) ? pool.map((e) => ({ ...e, weight: asWeight(e.weight) })) : pool);

export function poolsOf(g: MotionGraph, mg?: MotionGroups): Pool[] {
  const pools = new Map<string, Pool>();
  for (const c of g.clips) {
    for (const u of c.uses) {
      if (!KINDS.has(u.type) || !u.key || !u.active) continue;
      const kind = u.type as PoolKind;
      const id = `${kind}:${u.key}`;
      let p = pools.get(id);
      if (!p) {
        const posture = kind === 'event' ? (u.posture ?? 'stand') : kind === 'tier' ? (u.stance ?? 'stand') : 'stand';
        p = { key: u.key, kind, group: u.group ?? 'idle', posture, locked: editable(kind, u.key) ? null : (LOCKED[kind] ?? i18next.t('motions:pool.locked.other')), entries: [], after_s: u.after_s, interval_s: u.interval_s, no_repeat: u.no_repeat };
        pools.set(id, p);
      }
      if (!p.entries.some((e) => e.clip === c.name)) p.entries.push({ clip: c.name, weight: u.weight ?? null });
    }
  }
  const order = g.groups.map((x) => x.id);
  const rank = (p: Pool) => (order.includes(p.group) ? order.indexOf(p.group) : order.length);
  const sorted = (list: Pool[]) => list.sort((a, b) => Number(!!a.locked) - Number(!!b.locked) || rank(a) - rank(b) || a.key.localeCompare(b.key));
  const found = sorted([...pools.values()]);
  return mg ? sorted([...found, ...emptyPools(mg, g, found)]) : found;
}

/** agentd's event pools no clip of the graph uses that it proposes or refuses clips for, each in the group of its relatives. */
function emptyPools(mg: MotionGroups, g: MotionGraph, have: Pool[]): Pool[] {
  const out: Pool[] = [];
  for (const [key, x] of Object.entries(mg.pools)) {
    if (editable('tier', key) || have.some((p) => p.key === key) || x.pack.length > 0 || x.proposal.length + x.rejected.length === 0) continue;
    const base = key.split('@')[0]!;
    const prefix = key.split('.')[0];
    const group = g.groups.some((y) => y.id === base) ? base : (have.find((p) => p.key.split('.')[0] === prefix)?.group ?? 'idle');
    out.push({ key, kind: 'event', group, posture: x.posture, locked: null, entries: [] });
  }
  return out;
}

/** The pack's pool as an override starts it. */
export const packEntries = (p: Pool): MotionPoolEntry[] => p.entries.map((e) => ({ clip: e.clip, weight: asWeight(e.weight) }));

export function candidates(g: MotionGraph, ix: GraphIndex, posture: string, have: MotionPoolEntry[]): string[] {
  return Object.keys(g.chains).filter((k) => !danceChain(ix, k) && (ix.clips.get(k)?.stance?.start ?? 'stand') === posture && !have.some((e) => e.clip === k));
}
