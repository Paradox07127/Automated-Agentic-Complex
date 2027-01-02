import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type ModValues, modValues } from '../../common/looks.ts';
import { decodePlaces, type SavedPlace, type SavedPlaces } from '../../common/placement.ts';
import { isObject } from '../../common/json.ts';
import { readJson, writeJson } from '../files.ts';
import { appendLog } from '../log.ts';
import type { DisplayKey } from '../platform/screens.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

const placementLog = (supportDir: string) => (line: string) => appendLog(supportDir, 'placement', `PLACEMENT ${line}`);

/** Writes what `change` makes of state.json, which stays as it is while it cannot be read. Whether it was written. */
export function updateState(supportDir: string, change: (state: Record<string, unknown>) => Record<string, unknown>): boolean {
  const path = join(supportDir, 'state.json'), log = placementLog(supportDir);
  const state = readJson(path, log);
  return state !== null && writeJson(path, change(state), log);
}

export function readState(supportDir: string): Record<string, unknown> {
  return readJson(join(supportDir, 'state.json'), placementLog(supportDir)) ?? {};
}

function savePerCharacter(supportDir: string, character: string, values: Record<string, unknown>): void {
  updateState(supportDir, (state) => ({ ...state,
    ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { ...asObject(state[key]), [character]: value }])) }));
}

export const saveLastAppearance = (supportDir: string, character: string, appearance: string) =>
  savePerCharacter(supportDir, character, { last_appearance: appearance });
/** She starts in her package's own first look. */
export const forgetAppearance = (supportDir: string, character: string) =>
  savePerCharacter(supportDir, character, { last_appearance: undefined });
export const saveHiddenLayers = (supportDir: string, character: string, hidden: string[]) =>
  savePerCharacter(supportDir, character, { hidden_layers: hidden });
/** The switches the user last turned by pulling a garment off her or putting it back on, by look, each with the value that gave it. */
export const pulledSwitches = (supportDir: string, character: string): Record<string, ModValues> =>
  Object.fromEntries(Object.entries(asObject(asObject(readState(supportDir).pulled_switches)?.[character]) ?? {})
    .flatMap(([look, v]) => { const values = modValues(v); return values === null ? [] : [[look, values]]; }));
export const savePulledSwitches = (supportDir: string, character: string, pulled: Record<string, ModValues>) =>
  savePerCharacter(supportDir, character, { pulled_switches: pulled });
/** Points above the bottom of the visible frame; below it under 0. */
export const saveGround = (supportDir: string, character: string, ground: number) =>
  savePerCharacter(supportDir, character, { ground });

export function readGround(supportDir: string, character: string): number | null {
  const per = readState(supportDir).ground, g = isObject(per) ? per[character] : undefined;
  return typeof g === 'number' && Number.isFinite(g) ? g : null;
}

/** state.json's `display_keys`: the displays as the helper last named them (DisplayKeys). */
export function savedDisplayKeys(supportDir: string): { read(): DisplayKey[]; write(keys: DisplayKey[]): void } {
  return {
    read: () => (readState(supportDir).display_keys as DisplayKey[] | undefined) ?? [],
    write: (keys) => updateState(supportDir, (state) => ({ ...state, display_keys: keys })),
  };
}

/** The newest version 信箱 told of. */
export const updateTold = (supportDir: string) => readState(supportDir).update_told as string | undefined;
export const saveUpdateTold = (supportDir: string, version: string) =>
  updateState(supportDir, (state) => ({ ...state, update_told: version }));

export function lastCharacter(supportDir: string): string | undefined {
  const last = readState(supportDir).last_character;
  return typeof last === 'string' ? last : undefined;
}

export function saveLastCharacter(supportDir: string, character: string): void {
  updateState(supportDir, (state) => {
    const { last_character: last, recent_characters: before } = state as { last_character?: unknown; recent_characters?: string[] };
    const recent = new Set([character, typeof last === 'string' ? last : character, ...before ?? []]);
    return { ...state, last_character: character, recent_characters: [...recent] };
  });
}

/** An uninstalled package must not take over when imported again. Leave a damaged but installed choice alone. */
export function forgetRemovedCharacter(supportDir: string, installed: readonly string[]): void {
  updateState(supportDir, ({ last_character: last, recent_characters: recent, ...state }) => ({ ...state,
    ...(typeof last === 'string' && installed.includes(last) && { last_character: last }),
    ...(Array.isArray(recent) && { recent_characters: recent.filter((id) => installed.includes(id)) }) }));
}

/** What a window that picks files is for; each kind opens where its last one picked. */
export type PickKind = 'character' | 'dance' | 'music' | 'stage' | 'lyrics' | 'mod' | 'video' | 'model' | 'program' | 'scope' | 'plugin' | 'workspace' | 'photo';

/** Where the window of `kind` opens: its last folder, for music, stages and lyrics the dances' before their first; undefined when it is gone. */
export async function pickFolder(supportDir: string, kind: PickKind): Promise<string | undefined> {
  const folders = asObject(readState(supportDir).pick_folders), last = folders?.[kind] ?? (kind === 'music' || kind === 'stage' || kind === 'lyrics' ? folders?.dance : undefined);
  return typeof last === 'string' ? access(last).then(() => last, () => undefined) : undefined;
}

/** Keeps the folder that holds the first of `picked`. */
export function savePickFolder(supportDir: string, kind: PickKind, picked: string[]): void {
  if (picked.length === 0) return;
  updateState(supportDir, (state) => ({ ...state, pick_folders: { ...asObject(state.pick_folders), [kind]: dirname(picked[0]!) } }));
}

/** Where 拍照 keeps its pictures, though it may be gone; undefined for the standard folder. */
export function photoFolder(supportDir: string): string | undefined {
  const folder = readState(supportDir).photo_folder;
  return typeof folder === 'string' ? folder : undefined;
}
export const savePhotoFolder = (supportDir: string, folder: string) =>
  updateState(supportDir, (state) => ({ ...state, photo_folder: folder }));

export const readPlaces = (supportDir: string): SavedPlaces => decodePlaces(readState(supportDir).placement);

export const savePlace = (supportDir: string, character: string, place: SavedPlace) =>
  savePerCharacter(supportDir, character, { placement: place });
