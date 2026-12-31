// The pools the runtime draws chain starts from, as agentd names them. Only event pools and idle tiers can be overridden.
import type { MotionPoolEntry } from '../../../bridge';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import type { GraphIndex } from './chainPath';
import { GROUPS, type GraphPool, type MotionGraph, type PoolRefusal } from './graph';

export interface Pool extends GraphPool {
  /** Why it cannot be overridden; null when it can. */
  locked: string | null;
}

const LOCKED: Record<string, string> = labelTable(['activity', 'intent', 'speech'] as const, (id) => i18next.t(`motions:pool.locked.${id}`));

/** The slider's scale: 5 is the weight 1, 1 a tenth of it, 9 ten times it. */
export const OFTEN = { min: 1, normal: 5, max: 9 };
export const oftenOf = (weight: number) => Math.min(OFTEN.max, Math.max(OFTEN.min, Math.round((OFTEN.normal + 4 * Math.log10(weight)) * 10) / 10));
export const weightOf = (often: number) => Math.round(100 * 10 ** ((often - OFTEN.normal) / 4)) / 100;

export function poolsOf(g: MotionGraph): Pool[] {
  const rank = (p: Pool) => (GROUPS as readonly string[]).indexOf(p.group);
  return g.pools
    .map((p) => ({ ...p, locked: LOCKED[p.kind] ?? null }))
    .sort((a, b) => Number(!!a.locked) - Number(!!b.locked) || rank(a) - rank(b) || a.key.localeCompare(b.key));
}

const REFUSED: Record<PoolRefusal, string> = labelTable(['unknown_clip', 'excluded_family', 'no_return', 'stance_mismatch'] as const, (id) => i18next.t(`motions:pool.refused.${id}`));

/** Why `pool` never plays `clip`; null when it does. */
export function refusal(g: MotionGraph, ix: GraphIndex, pool: GraphPool, clip: string): string | null {
  const why = ix.clips.has(clip) ? pool.refusals && g.refusals[pool.refusals]?.[clip] : 'unknown_clip';
  return why ? REFUSED[why] : null;
}

/** The chains that play once put into `pool`, which has `have`. */
export function candidates(g: MotionGraph, ix: GraphIndex, pool: GraphPool, have: MotionPoolEntry[]): string[] {
  return Object.keys(g.chains).filter((k) => refusal(g, ix, pool, k) === null && !have.some((e) => e.clip === k));
}
