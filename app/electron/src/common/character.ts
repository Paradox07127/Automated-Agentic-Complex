// The values of `character.*` and `mmd.*`: motion_tool's lines and failures.
import { type DanceTrim, nameOk, SPEED_MAX, SPEED_MIN } from '../../../../protocol/ui-bridge/motion.mts';
import type { ImportedMotionEntry, MmdEntry } from '../../../../web/src/bridge/protocol.ts';
import { isKey, isObject, parseJson } from './json.ts';

type Json = Record<string, unknown>;

export type CharacterGender = 'female' | 'male';

/** An action, appearance or character id of 1–64 UTF-8 bytes, else null. */
export const motionID = (value: unknown): string | null => (isKey(value, 64) ? value : null);

/** A trimmed title of 1–64 characters, else null. */
export function motionTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return nameOk(value) ? value.trim() : null;
}

export interface MotionFailure { reason: string; detail: string }

/** A tool's failure: its last stderr line `{reason, detail}`, else `internal` with the stderr's end. */
export function toolFailure(stderr: string): MotionFailure {
  const line = parseJson(stderr.split(/\r?\n/).filter((l) => l !== '').at(-1) ?? '');
  if (isObject(line) && typeof line.reason === 'string') return { reason: line.reason, detail: typeof line.detail === 'string' ? line.detail : '' };
  return { reason: 'internal', detail: stderr.slice(-2000).trim() };
}

/** The tool's result line; an `internal` failure with the line when it is no JSON object or list, as when the tool died mid-print. */
export function resultLine(line: string, tool = 'motion_tool'): Json {
  const result = parseJson(line);
  if (typeof result !== 'object' || result === null) throw new MotionFailureError({ reason: 'internal', detail: `${tool} printed no result: ${line}` });
  return result as Json;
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
    hasBgm: m.has_bgm, warnings: m.warnings }) as ImportedMotionEntry);
}

/** What dance_tool has of a dance's trim. */
export const trimOf = (trim: unknown): DanceTrim | null => (Array.isArray(trim) ? { from: trim[0] as number, to: trim[1] as number } : null);

/** dance_tool `list`'s entries as `mmd.list` sends them. */
export function mmdEntries(line: Json): MmdEntry[] {
  return (line.entries as (Json & { bgm: Json | null; vocal: Json | null; stage: Json | null; lyrics: Json | null })[]).map(({ bgm, vocal, stage, lyrics, ...e }) => ({ id: e.id, title: e.title, durationS: e.duration_s, hasCamera: e.has_camera,
    useCamera: e.use_camera, ikOff: e.ik_off, footIk: e.foot_ik, trim: trimOf(e.trim), faceWeight: e.face_weight, marks: e.marks, importedAt: Date.parse(e.created_at as string),
    bgm: bgm && { name: bgm.name, offsetS: bgm.offset_s }, vocal: vocal && { name: vocal.name, offsetS: vocal.offset_s, volume: vocal.volume }, stage: stage && { name: stage.name },
    lyrics: lyrics && { name: lyrics.name, offsetS: lyrics.offset_s, shown: lyrics.shown },
    hasFace: e.has_face === true, project: e.project ?? null, role: e.role ?? null,
    failed: e.failed }) as MmdEntry);
}

/** The pictures of a package, each at `characters/<id>/<kind>.<its type>`. */
export const ART_TYPES = { head: 'png', portrait: 'png', card: 'webp' } as const;
export type ArtKind = keyof typeof ART_TYPES;
/** A picture of hers under `characters/<id>/`, without its type. */
export type PictureName = ArtKind | `stickers/${string}`;

export const isSpeed = (v: unknown): v is number => typeof v === 'number' && v >= SPEED_MIN && v <= SPEED_MAX;
