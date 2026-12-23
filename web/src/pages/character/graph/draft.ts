import type { ChainEdit, MotionOverrides, MotionPoolEntry } from '../../../bridge';
import { addEdit } from './chainEdit';

interface MotionDraft {
  /** Chain key → the value shown. */
  chains: Record<string, boolean>;
  /** Pool key → its whole pool; null gives it back to the pack. */
  pools: Record<string, MotionPoolEntry[] | null>;
  /** Clip → seconds; null gives it back to the pack. */
  blend: Record<string, number | null>;
}

export interface GraphDraft {
  over: MotionDraft;
  edits: ChainEdit[];
}

export const EMPTY_DRAFT: GraphDraft = { over: { chains: {}, pools: {}, blend: {} }, edits: [] };

const samePool = (a: MotionPoolEntry[] | undefined, b: MotionPoolEntry[] | null) =>
  (a ?? null) === b || (!!a && !!b && a.length === b.length && a.every((e, i) => e.clip === b[i]!.clip && e.weight === b[i]!.weight));

function merge<T>(stored: Record<string, T>, draft: Record<string, T | null>): Record<string, T> {
  const out = { ...stored };
  for (const [k, v] of Object.entries(draft)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

function put<K extends keyof MotionDraft>(d: GraphDraft, kind: K, key: string, value: MotionDraft[K][string], saved: boolean): GraphDraft {
  const next = { ...d.over[kind] } as Record<string, unknown>;
  if (saved) delete next[key];
  else next[key] = value;
  return { ...d, over: { ...d.over, [kind]: next } };
}

export const setPool = (d: GraphDraft, stored: MotionOverrides, key: string, pool: MotionPoolEntry[] | null) => put(d, 'pools', key, pool, samePool(stored.pools[key], pool));
export const setBlend = (d: GraphDraft, stored: MotionOverrides, clip: string, s: number | null) => put(d, 'blend', clip, s, (stored.blend_in[clip] ?? null) === s);
/** `saved` is the switch's value without a draft. */
export const setChain = (d: GraphDraft, key: string, on: boolean, saved: boolean) => put(d, 'chains', key, on, on === saved);
export const withEdit = (d: GraphDraft, e: ChainEdit): GraphDraft => ({ ...d, edits: addEdit(d.edits, e) });

export const unsaved = (d: GraphDraft) => Object.values(d.over).reduce((s, x) => s + Object.keys(x).length, 0) + d.edits.length;

export const blendsOf = (stored: MotionOverrides, d: GraphDraft) => merge(stored.blend_in, d.over.blend);

/** A chain's switch as shown: the draft over the stored set; without either it is on, as the chooser plays every chain not switched off. */
export const chainOn = (stored: MotionOverrides, d: GraphDraft) => (k: string) => d.over.chains[k] ?? stored.chains[k] ?? true;

export function nextOverrides(stored: MotionOverrides, d: GraphDraft, chains: string[]): MotionOverrides {
  const value = chainOn(stored, d);
  const out: MotionOverrides = { chains: Object.fromEntries(chains.filter((k) => !value(k)).map((k) => [k, false])), pools: merge(stored.pools, d.over.pools), blend_in: blendsOf(stored, d) };
  // config.json's notes have no editor on this page; they pass through unchanged.
  if (stored.notes) out.notes = stored.notes;
  return out;
}
