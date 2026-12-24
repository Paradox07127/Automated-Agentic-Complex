// The pools the runtime draws chain starts from, as agentd names them. Only event pools and idle tiers can be overridden.
import type { MotionPoolEntry } from '../../../bridge';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import type { GraphIndex } from './chainPath';
import { GROUPS, type GraphPool, type MotionGraph } from './graph';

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

export function candidates(g: MotionGraph, ix: GraphIndex, posture: string, have: MotionPoolEntry[]): string[] {
  return Object.keys(g.chains).filter((k) => (ix.clips.get(k)?.stance?.start ?? 'stand') === posture && !have.some((e) => e.clip === k));
}
