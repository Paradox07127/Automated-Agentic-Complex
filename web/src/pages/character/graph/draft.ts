// What the user changed since the last save, as one value that undo and redo step through: the override draft (pools,
// blends, chain switches, notes) saved through avatar.motionOverrides, and the structure edits applied through avatar.motionChain.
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
  /** Chain key → note; '' removes it. */
  notes: Record<string, string>;
}

export interface GraphDraft {
  over: MotionDraft;
  edits: ChainEdit[];
}

const EMPTY_OVER: MotionDraft = { chains: {}, pools: {}, blend: {}, notes: {} };
export const EMPTY_DRAFT: GraphDraft = { over: EMPTY_OVER, edits: [] };

const samePool = (a: MotionPoolEntry[] | undefined, b: MotionPoolEntry[] | null) =>
  (a ?? null) === b || (!!a && !!b && a.length === b.length && a.every((e, i) => e.clip === b[i]!.clip && e.weight === b[i]!.weight));

function merge<T>(stored: Record<string, T>, draft: Record<string, T | null>, keep: (v: T) => boolean = () => true): Record<string, T> {
  const out = { ...stored };
  for (const [k, v] of Object.entries(draft)) {
    if (v === null || !keep(v)) delete out[k];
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
export const setNote = (d: GraphDraft, stored: MotionOverrides, key: string, text: string) => put(d, 'notes', key, text, (stored.notes?.[key] ?? '') === text);
/** `saved` is the switch's value without a draft. */
export const setChain = (d: GraphDraft, key: string, on: boolean, saved: boolean) => put(d, 'chains', key, on, on === saved);
export const withEdit = (d: GraphDraft, e: ChainEdit): GraphDraft => ({ ...d, edits: addEdit(d.edits, e) });

/** Unsaved changes: one per pool, blend, switch and note, and one per structure edit. */
export const unsaved = (d: GraphDraft) => Object.values(d.over).reduce((s, x) => s + Object.keys(x).length, 0) + d.edits.length;
export const overCount = (d: GraphDraft) => unsaved(d) - d.edits.length;

/** A chain's switch as shown: the draft over the stored set over the pack's default. */
export const chainOn = (stored: MotionOverrides, d: GraphDraft, rows: ChainRow[]) => (k: string) =>
  d.over.chains[k] ?? stored.chains[k] ?? rows.find((r) => r.key === k)?.def ?? true;

/** The whole override set to save: chains that differ from their default, the stored rest with the draft over it. */
export function nextOverrides(stored: MotionOverrides, d: GraphDraft, rows: ChainRow[]): MotionOverrides {
  const value = chainOn(stored, d, rows);
  const chains = Object.fromEntries(rows.filter((r) => value(r.key) !== r.def).map((r) => [r.key, value(r.key)]));
  const out: MotionOverrides = { chains, pools: merge(stored.pools, d.over.pools), blend_in: merge(stored.blend_in, d.over.blend) };
  const kept = merge(stored.notes ?? {}, d.over.notes, (t) => t.trim() !== '');
  if (Object.keys(kept).length > 0) out.notes = kept;
  return out;
}
