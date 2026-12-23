import { join } from 'node:path';
import { type AvatarPlacement, decodePlacements, type Placements } from '../../common/placement.ts';
import { isObject } from '../../common/json.ts';
import { readJson, writeJson } from '../files.ts';
import { appendLog } from '../log.ts';
import type { DisplayKey } from '../platform/screens.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

const placementLog = (supportDir: string) => (line: string) => appendLog(supportDir, 'placement', `PLACEMENT ${line}`);

/** Null for a file that holds entries the all-or-nothing decode drops. */
const whole = <T extends object>(decode: (v: unknown) => T) => (v: unknown): T | null => {
  const d = decode(v);
  return isObject(v) && (Object.keys(d).length > 0 || Object.keys(v).length === 0) ? d : null;
};

function writeState(supportDir: string, state: Record<string, unknown>): void {
  writeJson(join(supportDir, 'state.json'), state, placementLog(supportDir));
}

export function readState(supportDir: string): Record<string, unknown> {
  return readJson(join(supportDir, 'state.json'), asObject, placementLog(supportDir)) ?? {};
}

function savePerCharacter(supportDir: string, character: string, values: Record<string, unknown>): void {
  const state = readState(supportDir);
  for (const [key, value] of Object.entries(values)) {
    const per = state[key];
    state[key] = { ...(isObject(per) ? per : {}), [character]: value };
  }
  writeState(supportDir, state);
}

export const saveLastAppearance = (supportDir: string, character: string, appearance: string) =>
  savePerCharacter(supportDir, character, { last_appearance: appearance });
export const saveHiddenLayers = (supportDir: string, character: string, hidden: string[]) =>
  savePerCharacter(supportDir, character, { hidden_layers: hidden });
/** Points above the bottom of the visible frame; below it under 0. */
export const saveGround = (supportDir: string, character: string, ground: number) =>
  savePerCharacter(supportDir, character, { ground });

export function readGround(supportDir: string, character: string): number | null {
  const per = readState(supportDir).ground, g = isObject(per) ? per[character] : undefined;
  return typeof g === 'number' && Number.isFinite(g) ? g : null;
}

/** Never goes back across restarts. */
export function nextTraceEpoch(supportDir: string, nowMs = Date.now()): number {
  const state = readState(supportDir);
  const epoch = Math.max((Number.isInteger(state.trace_epoch) ? state.trace_epoch as number : 0) + 1, Math.floor(nowMs));
  writeState(supportDir, { ...state, trace_epoch: epoch });
  return epoch;
}

/** state.json's `display_keys`: Windows's displays as the helper last named them (DisplayKeys). */
export function savedDisplayKeys(supportDir: string): { read(): DisplayKey[]; write(keys: DisplayKey[]): void } {
  return {
    read: () => (readState(supportDir).display_keys as DisplayKey[] | undefined) ?? [],
    write: (keys) => writeState(supportDir, { ...readState(supportDir), display_keys: keys }),
  };
}

export function lastCharacter(supportDir: string): string | undefined {
  const last = readState(supportDir).last_character;
  return typeof last === 'string' ? last : undefined;
}

export function saveLastCharacter(supportDir: string, character: string): void {
  writeState(supportDir, { ...readState(supportDir), last_character: character });
}

export function readPlacements(supportDir: string): Placements {
  return readJson(join(supportDir, 'placements.json'), whole(decodePlacements), placementLog(supportDir)) ?? {};
}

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
    writeJson(join(this.supportDir, 'placements.json'), this.placementsDoc, placementLog(this.supportDir));
  }

  recordReported(p: AvatarPlacement, character: string, display: number | string | null): void {
    if (display !== null) this.recordPlacement(character, display, { x: p.x, y: p.y, scale: p.scale });
    savePerCharacter(this.supportDir, character, { ...(display !== null && { last_display: display }), fullscreen_scale: p.scale });
  }
}
