// What the user changed since the last save, as one value that undo and redo step through: the override draft (pools,
// blends, chain switches) saved through avatar.motionOverrides, and the structure edits applied through avatar.motionChain.
import type { ChainEdit, MotionOverrides, MotionPoolEntry } from '../../../bridge';
import { addEdit } from './chainEdit';
import type { ChainRow } from './graph';

export interface MotionDraft {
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

const EMPTY_OVER: MotionDraft = { chains: {}, pools: {}, blend: {} };
export const EMPTY_DRAFT: GraphDraft = { over: EMPTY_OVER, edits: [] };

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

/** Sets `key` of one kind, dropping it from the draft when it is the saved value again. */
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

/** Unsaved changes: one per pool, blend and switch, and one per structure edit. */
export const unsaved = (d: GraphDraft) => Object.values(d.over).reduce((s, x) => s + Object.keys(x).length, 0) + d.edits.length;

/** Clip → the user's blend into it in seconds, the draft over the stored set; such a blend wins over the pack's. */
export const blendsOf = (stored: MotionOverrides, d: GraphDraft) => merge(stored.blend_in, d.over.blend);

/** A chain's switch as shown: the draft over the stored set; without either it is on, as the chooser plays every chain not switched off. */
export const chainOn = (stored: MotionOverrides, d: GraphDraft) => (k: string) => d.over.chains[k] ?? stored.chains[k] ?? true;

/** The whole override set to save: the chains switched off, the stored rest with the draft over it. */
export function nextOverrides(stored: MotionOverrides, d: GraphDraft, rows: ChainRow[]): MotionOverrides {
  const value = chainOn(stored, d);
  const chains = Object.fromEntries(rows.filter((r) => !value(r.key)).map((r) => [r.key, false]));
  const out: MotionOverrides = { chains, pools: merge(stored.pools, d.over.pools), blend_in: blendsOf(stored, d) };
  // config.json's notes have no editor on this page; they pass through unchanged.
  if (stored.notes && Object.keys(stored.notes).length > 0) out.notes = stored.notes;
  return out;
}
