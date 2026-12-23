// One character's whole motion override set as config.json `motion_overrides` keeps it
// (`{character: {chains, pools, blend_in, normal}}`; `normal`: the weight of a motion as frequent as the pack's weight 1, absent in
// a set saved with the pack's own weights) and `avatar.motionOverrides.*` carry it.
import { MOTION_OVERRIDES } from './c3.ts';
import { isKey, isObject } from './json.ts';
import { WEIGHT_NORMAL } from '../../../../protocol/ui-bridge/motion.mts';

interface PoolEntry { clip: string; weight: number }

export interface StoredOverrides {
  /** Chain key (its first clip) → on. */
  chains: Record<string, boolean>;
  pools: Record<string, PoolEntry[]>;
  /** Clip → seconds, 0–2. */
  blend_in: Record<string, number>;
}

const key = (v: unknown) => isKey(v, MOTION_OVERRIDES.keyBytes);

/** A `{chains, pools, blend_in}` object within MOTION_OVERRIDES; null when any part is not. Other keys are ignored. */
function parseOverrides(value: unknown): StoredOverrides | null {
  if (!isObject(value)) return null;
  const { chains, pools, blend_in: blend } = value;
  if (!isObject(chains) || Object.keys(chains).length > MOTION_OVERRIDES.chains || !isObject(pools)
    || Object.keys(pools).length > MOTION_OVERRIDES.pools || !isObject(blend) || Object.keys(blend).length > MOTION_OVERRIDES.blendIn) {
    return null;
  }
  const result: StoredOverrides = { chains: {}, pools: {}, blend_in: {} };
  for (const [k, v] of Object.entries(chains)) {
    if (!key(k) || typeof v !== 'boolean') return null;
    result.chains[k] = v;
  }
  for (const [k, v] of Object.entries(pools)) {
    if (!key(k) || !Array.isArray(v) || v.length < 1 || v.length > MOTION_OVERRIDES.poolEntries) return null;
    const entries: PoolEntry[] = [];
    for (const item of v) {
      if (!isObject(item) || !key(item.clip) || !Number.isInteger(item.weight) || (item.weight as number) < 1
        || (item.weight as number) > MOTION_OVERRIDES.weight) return null;
      entries.push({ clip: item.clip, weight: item.weight as number });
    }
    if (new Set(entries.map((e) => e.clip)).size !== entries.length) return null;
    result.pools[k] = entries;
  }
  for (const [k, v] of Object.entries(blend)) {
    if (!key(k) || typeof v !== 'number' || !(v >= 0 && v <= MOTION_OVERRIDES.blendSeconds)) return null;
    result.blend_in[k] = v;
  }
  return result;
}

/** `avatar.motionOverrides.set`'s argument: exactly `{chains, pools, blend_in}`; null otherwise. */
export function overridesArg(value: unknown): StoredOverrides | null {
  return isObject(value) && Object.keys(value).sort().join(',') === 'blend_in,chains,pools' ? parseOverrides(value) : null;
}

/** Nothing to send. */
export const overridesEmpty = (o: StoredOverrides): boolean =>
  Object.values(o).every((t) => Object.keys(t).length === 0);

/** Returns null when the character has no valid stored override set. */
export function loadOverrides(config: Record<string, unknown>, character: string): StoredOverrides | null {
  const all = config.motion_overrides, stored = isObject(all) ? all[character] : null, set = parseOverrides(stored);
  if (set !== null && (stored as { normal?: unknown }).normal === undefined) {
    for (const e of Object.values(set.pools).flat()) e.weight = Math.min(MOTION_OVERRIDES.weight, e.weight * WEIGHT_NORMAL);
  }
  return set;
}

/** The config.json object with the character's whole set; other characters and keys stay. */
export function storeOverrides(config: Record<string, unknown>, character: string, o: StoredOverrides): Record<string, unknown> {
  const all = isObject(config.motion_overrides) ? config.motion_overrides : {};
  return { ...config, motion_overrides: { ...all, [character]: { ...o, normal: WEIGHT_NORMAL } } };
}
