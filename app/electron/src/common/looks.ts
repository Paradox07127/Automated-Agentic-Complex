// Appearance, layers and mod settings from the renderer and saved config, and the two settings among her motions.
import { MAX_LINE } from './c3.ts';
import { motionID } from './character.ts';
import { isObject, utf8Bytes } from './json.ts';

export interface AppearanceOption { id: string; name: string; kind?: string; desc?: string }
export interface LayerOption { id: string; name: string; appearances?: string[] }
/** One appearance's mod switches: switch id → 0–255. */
export type ModValues = Record<string, number>;
export interface Adjusted { id: string; reason: string }
/** C3 `mod_settings`; `req` null for her own report. */
export interface ModReceipt { req: number | null; character: string; appearance: string; values: ModValues; adjusted: { id: string; reason: 'defaulted' | 'unsupported' }[] }

const MAX_MODS = 64;

const ID = /^[a-z][a-z0-9_]{0,31}$/;

/** `{switch id: 0–255}`, at most 64 entries. Returns null for an invalid table. */
export function modValues(v: unknown): ModValues | null {
  if (!isObject(v) || Object.keys(v).length > MAX_MODS) return null;
  for (const [k, x] of Object.entries(v)) {
    if (!ID.test(k) || typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x > 255) return null;
  }
  return v as ModValues;
}

/** `--agentic-complex-mod-settings`'s JSON; null with nothing to pass or over a line. */
export function modArgument(all: Record<string, ModValues>): string | null {
  if (Object.keys(all).length === 0) return null;
  const text = JSON.stringify(all);
  return utf8Bytes(text) <= MAX_LINE ? text : null;
}

/** The one look the package of a model of the user's has. */
export const MODEL_LOOK = 'default';

/** `character`'s sets as the package `shown` she is drawn from takes them: a model she wears, which `worn` tells, keeps its set under the model's id. */
export function packageSettings(all: Record<string, ModValues>, character: string, shown: string, worn: (id: string) => boolean): Record<string, ModValues> {
  if (shown === character) return Object.fromEntries(Object.entries(all).filter(([id]) => !worn(id)));
  const own = all[shown];
  return own === undefined ? {} : { [MODEL_LOOK]: own };
}

/** Skip appearances with invalid switch tables in config.json. */
export function storedModSettings(config: Record<string, unknown>, character: string): Record<string, ModValues> {
  const all = isObject(config.mod_settings) ? config.mod_settings[character] : undefined;
  const out: Record<string, ModValues> = {};
  if (!isObject(all)) return out;
  for (const [appearance, v] of Object.entries(all)) {
    const values = modValues(v);
    if (motionID(appearance) !== null && values !== null) out[appearance] = values;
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

/** The rows of every character's motion list that are settings → their config.json keys: the pages show them in 设置 only, and
 *  she takes them with her motions' switches. */
export const SETTING_ROWS: Readonly<Record<string, string>> = { look_cursor: 'look_at_cursor', drag_sway: 'drag_inertia' };

export const settingRows = (config: Record<string, unknown>): Record<string, boolean> =>
  Object.fromEntries(Object.entries(SETTING_ROWS).map(([id, key]) => [id, config[key] !== false]));

/** Config.json without the setting rows it kept per character: one that is off for a character turns the setting off. Null when it keeps none. */
export function foldSettingRows(config: Record<string, unknown>): Record<string, unknown> | null {
  if (!isObject(config.action_switches)) return null;
  const next: Record<string, unknown> = { ...config }, tables: Record<string, unknown> = {};
  let found = false;
  for (const [character, table] of Object.entries(config.action_switches)) {
    const rest = isObject(table) ? { ...table } : {};
    for (const [id, key] of Object.entries(SETTING_ROWS)) {
      if (!(id in rest)) continue;
      found = true;
      if (rest[id] === false) next[key] = false;
      delete rest[id];
    }
    if (Object.keys(rest).length > 0) tables[character] = rest;
  }
  return found ? { ...next, action_switches: tables } : null;
}
