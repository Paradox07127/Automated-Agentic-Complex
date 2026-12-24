// The values of `character.*` and `mmd.*`: motion_tool's lines and failures, config.json `motion_playlist`.
import type { ImportedMotionEntry, MmdEntry, MotionPlaylist } from '../../../../web/src/bridge/protocol.ts';
import { BridgeFailure } from './bridge.ts';
import { isKey, isObject, parseJson } from './json.ts';

type Json = Record<string, unknown>;

export type CharacterGender = 'female' | 'male';

/** An action, appearance or character id of 1–64 UTF-8 bytes, else null. */
export const motionID = (value: unknown): string | null => (isKey(value, 64) ? value : null);

/** A trimmed title of 1–64 characters, else null. */
export function motionTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  const count = [...new Intl.Segmenter().segment(title)].length;
  return count >= 1 && count <= 64 ? title : null;
}

export interface MotionFailure { reason: string; detail: string }

/** A tool's failure: its last stderr line `{reason, detail}`, else `internal` with the stderr's end. */
export function toolFailure(stderr: string): MotionFailure {
  const line = parseJson(stderr.split(/\r?\n/).filter((l) => l !== '').at(-1) ?? '');
  if (isObject(line) && typeof line.reason === 'string') return { reason: line.reason, detail: typeof line.detail === 'string' ? line.detail : '' };
  return { reason: 'internal', detail: stderr.slice(-2000).trim() };
}

/** The tool's result line; an `internal` failure with the line when it is not JSON, as when the tool died mid-print. */
export function resultLine(line: string, tool = 'motion_tool'): Json {
  try {
    return JSON.parse(line) as Json;
  } catch {
    throw new MotionFailureError({ reason: 'internal', detail: `${tool} printed no result: ${line}` });
  }
}

export class MotionFailureError extends Error {
  readonly failure: MotionFailure;

  constructor(failure: MotionFailure) {
    super(failure.detail);
    this.failure = failure;
  }
}

/** motion_tool `list`'s motions as `character.listImportedMotions` sends them. */
export function importedMotions(line: Json): ImportedMotionEntry[] {
  return (line.motions as Json[]).map((m: Json) => ({ id: m.id, clip: m.clip, title: m.title, format: m.format, durationS: m.duration_s,
    hasBgm: m.has_bgm, createdAt: m.created_at ?? null, warnings: m.warnings }) as ImportedMotionEntry);
}

/** motion_tool `mmd-list`'s entries as `mmd.list` sends them. */
export function mmdEntries(line: Json): MmdEntry[] {
  return (line.entries as Json[]).map((e: Json) => ({ id: e.id, title: e.title, durationS: e.duration_s, hasBgm: e.has_bgm, hasCamera: e.has_camera,
    hasFace: e.has_face === true, project: e.project ?? null, role: e.role ?? null, createdAt: e.created_at,
    characters: (e.characters as Json[]).map((c: Json) => ({ id: c.id, state: c.state, reason: c.reason ?? null })) }) as MmdEntry);
}

/** The pictures of a package, each at `characters/<id>/<kind>.<its type>`. */
export const ART_TYPES = { head: 'png', portrait: 'png', silhouette: 'webp', card: 'webp' } as const;
export type ArtKind = keyof typeof ART_TYPES;

const LOOPS = ['off', 'one', 'all', 'shuffle'];
/** The play speeds a page may ask for. */
export const SPEEDS: readonly number[] = [0.5, 1, 2];

/** config.json `motion_playlist`, the one list of every character: without an `items` array it is empty; invalid ids are
 *  dropped, an unknown `loop` is `off`, an unknown `speed` is 1. */
export function decodePlaylist(raw: unknown): MotionPlaylist {
  if (!isObject(raw) || !Array.isArray(raw.items)) return { items: [], loop: 'off', speed: 1 };
  const items = raw.items.filter((i): i is string => motionID(i) !== null).slice(0, 192);
  const loop = typeof raw.loop === 'string' && LOOPS.includes(raw.loop) ? raw.loop as MotionPlaylist['loop'] : 'off';
  const speed = typeof raw.speed === 'number' && SPEEDS.includes(raw.speed) ? raw.speed as MotionPlaylist['speed'] : 1;
  return { items, loop, speed };
}

/** `character.setPlaylist`'s argument: at most 192 action ids, `off|one|all|shuffle`, 0.5, 1 or 2. */
export function playlistArg(value: unknown): MotionPlaylist {
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > 192 || typeof value.loop !== 'string'
    || !LOOPS.includes(value.loop) || typeof value.speed !== 'number' || !SPEEDS.includes(value.speed)) {
    throw new BridgeFailure('invalid_args', '{items, loop: off|one|all|shuffle, speed: 0.5|1|2}');
  }
  if (!value.items.every((i) => motionID(i) !== null)) throw new BridgeFailure('invalid_args', 'items: action ids of 1-64 bytes');
  return { items: value.items as string[], loop: value.loop as MotionPlaylist['loop'], speed: value.speed as MotionPlaylist['speed'] };
}
