// The placement files of a support dir: window-positions.json and placements.json (read once, written whole on each record) and the placement keys
// of state.json (read, changed and written back on each save, its other keys kept).
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type AvatarPlacement, decodePlacements, decodePositions, type DisplayKey, type Placements, type Positions, type Rect, type ScreenInfo,
  withPosition,
} from '../../common/placement.ts';
import { asObject, isObject } from '../../common/json.ts';
import { writeAtomic } from '../files.ts';
import { appendLog } from '../log.ts';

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
    appendLog(supportDir, 'placement', `PLACEMENT unreadable ${file} not moved: ${e instanceof Error ? e.message : String(e)}`);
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
    appendLog(supportDir, 'placement', `PLACEMENT write_failed ${file} ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `<support>/state.json` as an object; `{}` when it is missing or not one (then moved aside). */
export function readState(supportDir: string): Record<string, unknown> {
  return readJson(supportDir, 'state.json', asObject) ?? {};
}

/** state.json's per-character saves: `state[key][character] = value`. */
function savePerCharacter(supportDir: string, key: string, character: string, value: unknown): void {
  const state = readState(supportDir);
  const per = state[key];
  state[key] = { ...(isObject(per) ? per : {}), [character]: value };
  writeJson(supportDir, 'state.json', state);
}

export const saveWindowScale = (supportDir: string, character: string, scale: number) =>
  savePerCharacter(supportDir, 'window_scale', character, scale);
export const saveLastDisplay = (supportDir: string, character: string, display: number | string) =>
  savePerCharacter(supportDir, 'last_display', character, display);
const saveFullscreenScale = (supportDir: string, character: string, scale: number) =>
  savePerCharacter(supportDir, 'fullscreen_scale', character, scale);
export const saveLastAppearance = (supportDir: string, character: string, appearance: string) =>
  savePerCharacter(supportDir, 'last_appearance', character, appearance);
export const saveHiddenLayers = (supportDir: string, character: string, hidden: string[]) =>
  savePerCharacter(supportDir, 'hidden_layers', character, hidden);
/** 调整大小's 地面高度: her standing line above the bottom of the visible frame, in placement points; below it under 0. */
export const saveGround = (supportDir: string, character: string, ground: number) =>
  savePerCharacter(supportDir, 'ground', character, ground);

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
  private positionsDoc: Positions;
  private placementsDoc: Placements;

  constructor(supportDir: string) {
    this.supportDir = supportDir;
    this.positionsDoc = readJson(supportDir, 'window-positions.json', whole(decodePositions)) ?? {};
    this.placementsDoc = readPlacements(supportDir);
  }

  get positions(): Positions { return this.positionsDoc; }
  get placements(): Placements { return this.placementsDoc; }

  /** A frame on no display, or on one without a key, is dropped. */
  recordPosition(character: string, frame: Rect, screens: ScreenInfo[], key: DisplayKey): void {
    const next = withPosition(this.positionsDoc, character, frame, screens, key);
    if (next === null) return;
    this.positionsDoc = next;
    writeJson(this.supportDir, 'window-positions.json', next);
  }

  recordPlacement(character: string, display: number | string, entry: { x: number; y: number; scale: number }): void {
    this.placementsDoc = { ...this.placementsDoc, [character]: { ...this.placementsDoc[character], [String(display)]: entry } };
    writeJson(this.supportDir, 'placements.json', this.placementsDoc);
  }

  /** By the reporting avatar's applied viewport; nothing before one is known. `display`: the key of `p`'s display, without
   *  which only the scale is kept. */
  recordReported(p: AvatarPlacement, viewport: string | null, character: string, display: number | string | null): void {
    if (viewport === 'window') {
      saveWindowScale(this.supportDir, character, p.scale);
    } else if (viewport === 'fullscreen') {
      if (display !== null) {
        this.recordPlacement(character, display, { x: p.x, y: p.y, scale: p.scale });
        saveLastDisplay(this.supportDir, character, display);
      }
      saveFullscreenScale(this.supportDir, character, p.scale);
    }
  }
}
