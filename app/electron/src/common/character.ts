// The values of `character.*` and `mmd.*`: motion_tool's lines and failures, config.json `motion_playlist`.
import { SPEED_MAX, SPEED_MIN } from '../../../../protocol/ui-bridge/motion.mts';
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

/** dance_tool `list`'s entries as `mmd.list` sends them. */
export function mmdEntries(line: Json): MmdEntry[] {
  return (line.entries as (Json & { bgm: Json | null; vocal: Json | null; stage: Json | null; lyrics: Json | null })[]).map(({ bgm, vocal, stage, lyrics, ...e }) => ({ id: e.id, title: e.title, durationS: e.duration_s, hasCamera: e.has_camera,
    bgm: bgm && { name: bgm.name, offsetS: bgm.offset_s }, vocal: vocal && { name: vocal.name, offsetS: vocal.offset_s, volume: vocal.volume }, stage: stage && { name: stage.name },
    lyrics: lyrics && { name: lyrics.name, offsetS: lyrics.offset_s, shown: lyrics.shown },
    hasFace: e.has_face === true, project: e.project ?? null, role: e.role ?? null, createdAt: e.created_at,
    failed: e.failed }) as MmdEntry);
}

/** The pictures of a package, each at `characters/<id>/<kind>.<its type>`. */
export const ART_TYPES = { head: 'png', portrait: 'png', silhouette: 'webp', card: 'webp' } as const;
export type ArtKind = keyof typeof ART_TYPES;

const LOOPS = ['off', 'one', 'all', 'shuffle'];
export const isSpeed = (v: unknown): v is number => typeof v === 'number' && v >= SPEED_MIN && v <= SPEED_MAX;

/** config.json `motion_playlist`, the one list of every character: without an `items` array it is empty; invalid ids are
 *  dropped, an unknown `loop` is `off`, an unknown `speed` is 1. */
export function decodePlaylist(raw: unknown): MotionPlaylist {
  if (!isObject(raw) || !Array.isArray(raw.items)) return { items: [], loop: 'off', speed: 1 };
  const items = raw.items.filter((i): i is string => motionID(i) !== null);
  const loop = typeof raw.loop === 'string' && LOOPS.includes(raw.loop) ? raw.loop as MotionPlaylist['loop'] : 'off';
  const speed = isSpeed(raw.speed) ? raw.speed : 1;
  return { items, loop, speed };
}

/** `character.setPlaylist`'s argument: action ids, `off|one|all|shuffle`, a speed from SPEED_MIN to SPEED_MAX. */
export function playlistArg(value: unknown): MotionPlaylist {
  if (!isObject(value) || !Array.isArray(value.items) || typeof value.loop !== 'string'
    || !LOOPS.includes(value.loop) || !isSpeed(value.speed)) {
    throw new BridgeFailure('invalid_args', '{items, loop: off|one|all|shuffle, speed: 0.25–2}');
  }
  if (!value.items.every((i) => motionID(i) !== null)) throw new BridgeFailure('invalid_args', 'items: action ids of 1-64 bytes');
  return { items: value.items as string[], loop: value.loop as MotionPlaylist['loop'], speed: value.speed };
}
