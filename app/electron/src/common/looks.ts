// Appearance, layers, mod settings and action switches from the renderer and saved config.
import { MAX_LINE } from './c3.ts';
import { isObject } from './json.ts';

export interface AppearanceOption { id: string; name: string; kind?: string; desc?: string }
export interface LayerOption { id: string; name: string; appearances?: string[] }
/** One appearance's mod switches: switch id → 0–255. */
export type ModValues = Record<string, number>;
export interface Adjusted { id: string; reason: string }
/** C3 `mod_settings`; `req` null for her own report. */
export interface ModReceipt { req: number | null; character: string; appearance: string; values: ModValues; adjusted: Adjusted[] }
/** C3 `action_switches`. */
export interface SwitchReply { character: string; switches: Record<string, boolean>; adjusted: Adjusted[]; error?: string }

const MAX_ID = 64;
const MAX_MODS = 64;

const ID = /^[a-z][a-z0-9_]{0,31}$/;
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** `{switch id: 0–255}`, at most 64 entries. Returns null for an invalid table. */
export function modValues(v: unknown): ModValues | null {
  if (!isObject(v) || Object.keys(v).length > MAX_MODS) return null;
  for (const [k, x] of Object.entries(v)) {
    if (!ID.test(k) || typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 255) return null;
  }
  return v as ModValues;
}

/** 1–64 bytes. */
export const modAppearance = (v: unknown): string | null => (typeof v === 'string' && bytes(v) >= 1 && bytes(v) <= MAX_ID ? v : null);

const sorted = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.keys(o).sort().map((k) => [k, isObject(o[k]) ? sorted(o[k] as Record<string, unknown>) : o[k]]));

/** `--agentic-complex-mod-settings`'s JSON, keys sorted; null with nothing to pass or over a line. */
export function modArgument(all: Record<string, ModValues>): string | null {
  if (Object.keys(all).length === 0) return null;
  const text = JSON.stringify(sorted(all));
  return bytes(text) <= MAX_LINE ? text : null;
}

/** Skip appearances with invalid switch tables in config.json. */
export function storedModSettings(config: Record<string, unknown>, character: string): Record<string, ModValues> {
  const all = isObject(config.mod_settings) ? config.mod_settings[character] : undefined;
  const out: Record<string, ModValues> = {};
  if (!isObject(all)) return out;
  for (const [appearance, v] of Object.entries(all)) {
    const values = modValues(v);
    if (modAppearance(appearance) !== null && values !== null) out[appearance] = values;
  }
  return out;
}

/** Config.json with the character's appearances; none drops the character. */
export function withModSettings(config: Record<string, unknown>, character: string, appearances: Record<string, ModValues>): Record<string, unknown> {
  const all = { ...(isObject(config.mod_settings) ? config.mod_settings : {}) };
  if (Object.keys(appearances).length === 0) delete all[character];
  else all[character] = appearances;
  return { ...config, mod_settings: all };
}

/** The user's table for the character; null when there is none. */
export function storedSwitches(config: Record<string, unknown>, character: string): Record<string, boolean> | null {
  const table = isObject(config.action_switches) ? config.action_switches[character] : undefined;
  return isObject(table) && Object.values(table).every((v) => typeof v === 'boolean') ? table as Record<string, boolean> : null;
}

export function withSwitches(config: Record<string, unknown>, character: string, switches: Record<string, boolean>): Record<string, unknown> {
  return { ...config, action_switches: { ...(isObject(config.action_switches) ? config.action_switches : {}), [character]: switches } };
}
