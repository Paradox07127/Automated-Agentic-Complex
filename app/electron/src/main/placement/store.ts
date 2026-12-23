// The placement files of a support dir: placements.json (read once, written whole on each record) and the placement keys
// of state.json (read, changed and written back on each save, its other keys kept).
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type AvatarPlacement, decodePlacements, type Placements } from '../../common/placement.ts';
import { isObject } from '../../common/json.ts';
import { writeAtomic } from '../files.ts';
import { appendLog } from '../log.ts';
import type { DisplayKey } from '../platform/screens.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** `file` as `decode` takes its JSON; null when it is missing or does not read. One whose bytes do not decode moves to
 *  `<file>.unreadable`, replacing an older one, so the next save does not write over them. */
function readJson<T>(supportDir: string, file: string, decode: (v: unknown) => T | null): T | null {
  const path = join(supportDir, file);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const v = decode(JSON.parse(text));
    if (v !== null) return v;
  } catch {
    // Not JSON: moved aside below.
  }
  try {
    renameSync(path, `${path}.unreadable`);
    appendLog(supportDir, 'placement', `PLACEMENT unreadable ${file} moved to ${file}.unreadable`);
  } catch (e) {
    appendLog(supportDir, 'placement', `PLACEMENT unreadable ${file} not moved: ${errorText(e)}`);
  }
  return null;
}

/** A placement file's decode, null for one that holds entries the all-or-nothing decode drops. */
const whole = <T extends object>(decode: (v: unknown) => T) => (v: unknown): T | null => {
  const d = decode(v);
  return isObject(v) && (Object.keys(d).length > 0 || Object.keys(v).length === 0) ? d : null;
};

/** `.atomic`: a temp file renamed over the old one; a failed write is logged and the value lasts this launch only. */
function writeJson(supportDir: string, file: string, value: unknown): void {
  const path = join(supportDir, file);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, JSON.stringify(value));
  } catch (e) {
    appendLog(supportDir, 'placement', `PLACEMENT write_failed ${file} ${errorText(e)}`);
  }
}

/** `<support>/state.json` as an object; `{}` when it is missing or not one (then moved aside). */
export function readState(supportDir: string): Record<string, unknown> {
  return readJson(supportDir, 'state.json', asObject) ?? {};
}

/** state.json's per-character saves, read and written once: `state[key][character] = value` for each of `values`. */
function savePerCharacter(supportDir: string, character: string, values: Record<string, unknown>): void {
  const state = readState(supportDir);
  for (const [key, value] of Object.entries(values)) {
    const per = state[key];
    state[key] = { ...(isObject(per) ? per : {}), [character]: value };
  }
  writeJson(supportDir, 'state.json', state);
}

export const saveLastAppearance = (supportDir: string, character: string, appearance: string) =>
  savePerCharacter(supportDir, character, { last_appearance: appearance });
export const saveHiddenLayers = (supportDir: string, character: string, hidden: string[]) =>
  savePerCharacter(supportDir, character, { hidden_layers: hidden });
/** 调整大小's 地面高度: her standing line above the bottom of the visible frame, in placement points; below it under 0. */
export const saveGround = (supportDir: string, character: string, ground: number) =>
  savePerCharacter(supportDir, character, { ground });

/** The saved 地面高度 of `character`; null when none is saved. */
export function readGround(supportDir: string, character: string): number | null {
  const per = readState(supportDir).ground, g = isObject(per) ? per[character] : undefined;
  return typeof g === 'number' && Number.isFinite(g) ? g : null;
}

/** Max(last + 1, now in Unix ms), saved so it never goes back across restarts. */
export function nextTraceEpoch(supportDir: string, nowMs = Date.now()): number {
  const state = readState(supportDir);
  const epoch = Math.max((Number.isInteger(state.trace_epoch) ? state.trace_epoch as number : 0) + 1, Math.floor(nowMs));
  writeJson(supportDir, 'state.json', { ...state, trace_epoch: epoch });
  return epoch;
}

/** state.json's `display_keys`: Windows's displays as the helper last named them (DisplayKeys). */
export function savedDisplayKeys(supportDir: string): { read(): DisplayKey[]; write(keys: DisplayKey[]): void } {
  return {
    read: () => (readState(supportDir).display_keys as DisplayKey[] | undefined) ?? [],
    write: (keys) => writeJson(supportDir, 'state.json', { ...readState(supportDir), display_keys: keys }),
  };
}

/** state.json's `last_character`. */
export function lastCharacter(supportDir: string): string | undefined {
  const last = readState(supportDir).last_character;
  return typeof last === 'string' ? last : undefined;
}

export function saveLastCharacter(supportDir: string, character: string): void {
  writeJson(supportDir, 'state.json', { ...readState(supportDir), last_character: character });
}

/** `<support>/placements.json` as it is now; `{}` when it is missing or does not decode (then moved aside). */
export function readPlacements(supportDir: string): Placements {
  return readJson(supportDir, 'placements.json', whole(decodePlacements)) ?? {};
}

/** The placement files of one support dir. */
export class PlacementFiles {
  readonly supportDir: string;
  private placementsDoc: Placements;

  constructor(supportDir: string) {
    this.supportDir = supportDir;
    this.placementsDoc = readPlacements(supportDir);
  }

  get placements(): Placements { return this.placementsDoc; }

  recordPlacement(character: string, display: number | string, entry: { x: number; y: number; scale: number }): void {
    this.placementsDoc = { ...this.placementsDoc, [character]: { ...this.placementsDoc[character], [String(display)]: entry } };
    writeJson(this.supportDir, 'placements.json', this.placementsDoc);
  }

  /** `display`: the key of `p`'s display, without which only the scale is kept. */
  recordReported(p: AvatarPlacement, character: string, display: number | string | null): void {
    if (display !== null) this.recordPlacement(character, display, { x: p.x, y: p.y, scale: p.scale });
    savePerCharacter(this.supportDir, character, { ...(display !== null && { last_display: display }), fullscreen_scale: p.scale });
  }
}
