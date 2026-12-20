// The character library ops' values (`character.*`, `playlist.*`, `mmd.*`): character.list entries, motion_tool
// lines and failures, config.json `motion_playlist`.
import { BridgeFailure } from './bridge.ts';
import { characterDefinitionFromObject } from './config.ts';
import { isObject } from './json.ts';

type Json = Record<string, unknown>;

/** protocol.ts `CharacterEntry` of a package's `character.json`. Appearances and layers come from the renderer, so none yet;
 *  head, portrait and background depend on the package's files. `voice`: the package has a voice profile (character_library.py
 *  `voice_enabled`). */
export function characterEntry(def: Json, id: string, active: boolean): Json {
  const { name } = characterDefinitionFromObject(def, id);
  const names = isObject(def.display) && isObject(def.display.name) ? def.display.name : {};
  const voice = isObject(def.components) && def.components.voice != null;
  return { id, name, en: typeof names.en === 'string' ? names.en : '', active, appearances: [], voice };
}

export type CharacterGender = 'female' | 'male';

/** The value of the 性别 field among a game data document's `fields` (character_library.py `game_data()`), as the packages write
 *  it; none for any other value. */
export function characterGender(gameData: Json): CharacterGender | undefined {
  const field = Array.isArray(gameData.fields) ? gameData.fields.find((f: unknown) => isObject(f) && f.label === '性别') : undefined;
  const value = isObject(field) ? field.value : undefined;
  return value === '女' ? 'female' : value === '男' ? 'male' : undefined;
}

export interface ImportCounts { outfits: number; motions: number }

/** character_library.py `import_counts` from the parsed `user/<id>/imports/{outfit,motion}/imports.json` and
 *  `mmd-library/index.json` (undefined for a missing file): the live records, a shared dance counted when `baked(id)`.
 *  Null for a document of another shape. */
export function importCounts(outfits: unknown, motions: unknown, mmd: unknown, baked: (id: string) => boolean): ImportCounts | null {
  const live = (doc: unknown, key: string): Json[] | null => {
    if (doc === undefined) return [];
    if (!isObject(doc)) return null;
    const rows = doc[key] ?? [];
    return Array.isArray(rows) ? rows.filter((r): r is Json => isObject(r) && r.removed_at == null) : null;
  };
  const [o, m, d] = [live(outfits, 'imports'), live(motions, 'imports'), live(mmd, 'entries')];
  if (o === null || m === null || d === null) return null;
  return { outfits: o.length, motions: m.length + d.filter((e) => typeof e.id === 'string' && baked(e.id)).length };
}

/** An action id of 1–64 UTF-8 bytes, else null. */
export function motionID(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bytes = new TextEncoder().encode(value).length;
  return bytes >= 1 && bytes <= 64 ? value : null;
}

/** A trimmed title of 1–64 characters, else null. */
export function motionTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  const count = [...new Intl.Segmenter().segment(title)].length;
  return count >= 1 && count <= 64 ? title : null;
}

export interface MotionFailure { reason: string; detail: string }

const REASONS = new Set(['too_many_actions', 'too_many_media', 'bad_vmd', 'too_long', 'missing_bones', 'busy', 'validate_failed',
  'internal', 'unsupported_format', 'bad_source', 'no_animation', 'unmapped_skeleton', 'already_imported', 'unknown_action',
  'not_imported', 'bad_title', 'bad_zip', 'linked_motion', 'outside_package']);

/** motion_tool's failure: its last stderr line `{reason, detail}` with a known reason, else `internal` with the stderr's end. */
export function toolFailure(stderr: string): MotionFailure {
  const last = stderr.split(/\r?\n/).filter((l) => l !== '').at(-1) ?? '';
  try {
    const line: unknown = JSON.parse(last);
    if (isObject(line) && typeof line.reason === 'string' && REASONS.has(line.reason)) {
      return { reason: line.reason, detail: typeof line.detail === 'string' ? line.detail : '' };
    }
  } catch { /* not a failure line */ }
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

/** `{ok: true, ...fields}`, or motion_tool's `{ok: false, reason, detail}`. */
export function motionReply(result: Json | MotionFailure, ok: boolean): Json {
  return ok ? { ...result, ok: true } : { ok: false, reason: result.reason, detail: result.detail };
}

/** motion_tool `list`'s motions as `character.listImportedMotions` sends them. */
export function importedMotions(line: Json): Json[] {
  return (line.motions as Json[]).map((m: Json) => ({ id: m.id, clip: m.clip, title: m.title, format: m.format, durationS: m.duration_s,
    hasBgm: m.has_bgm, createdAt: m.created_at ?? null, warnings: m.warnings }));
}

/** motion_tool `mmd-list`'s entries as `mmd.list` sends them. */
export function mmdEntries(line: Json): Json[] {
  return (line.entries as Json[]).map((e: Json) => ({ id: e.id, title: e.title, durationS: e.duration_s, hasBgm: e.has_bgm, hasCamera: e.has_camera,
    hasFace: e.has_face === true, project: e.project ?? null, role: e.role ?? null, createdAt: e.created_at,
    characters: (e.characters as Json[]).map((c: Json) => ({ id: c.id, state: c.state, reason: c.reason ?? null })) }));
}

/** The files `characters/<id>/<kind>.png` may name. */
export type ArtKind = 'head' | 'portrait';

export interface AssetReference { file: string }

const EXECUTABLE_SUFFIXES = new Set(['py', 'pyc', 'sh', 'command', 'dylib', 'so', 'exe', 'dll']);

/** CharacterPackage.validate's path rule: relative, `/`-separated, no empty, `.` or `..` part, no backslash or NUL. */
export function isPackagePath(file: string): boolean {
  return !file.startsWith('/') && !file.includes('\\') && !file.includes('\0')
    && file.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** The head or portrait before the file is read: `components.ui.<kind>` of `character.json` when its `file` is a package
 *  path (CharacterPackage.validate); null otherwise. */
export function artReference(def: Json, kind: ArtKind): AssetReference | null {
  if (!isObject(def.components) || !isObject(def.components.ui)) return null;
  const ref = def.components.ui[kind];
  if (!isObject(ref) || typeof ref.file !== 'string' || !isPackagePath(ref.file)) return null;
  if (EXECUTABLE_SUFFIXES.has(/\.([^./]*)$/.exec(ref.file)?.[1]?.toLowerCase() ?? '')) return null;
  return { file: ref.file };
}

export interface Playlist { items: string[]; loop: 'off' | 'one' | 'all'; speed: number }

const LOOPS = ['off', 'one', 'all'];
const SPEEDS = [0.5, 1, 2];

/** config.json `motion_playlist`, the one list of every character: without an `items` array it is empty; invalid ids are
 *  dropped, an unknown `loop` is `off`, an unknown `speed` is 1. */
export function decodePlaylist(raw: unknown): Playlist {
  if (!isObject(raw) || !Array.isArray(raw.items)) return { items: [], loop: 'off', speed: 1 };
  const items = raw.items.filter((i): i is string => motionID(i) !== null).slice(0, 192);
  const loop = typeof raw.loop === 'string' && LOOPS.includes(raw.loop) ? raw.loop as Playlist['loop'] : 'off';
  const speed = typeof raw.speed === 'number' && SPEEDS.includes(raw.speed) ? raw.speed : 1;
  return { items, loop, speed };
}

/** `character.setPlaylist`'s argument: at most 192 action ids, `off|one|all`, 0.5, 1 or 2. */
export function playlistArg(value: unknown): Playlist {
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > 192 || typeof value.loop !== 'string'
    || !LOOPS.includes(value.loop) || typeof value.speed !== 'number' || !SPEEDS.includes(value.speed)) {
    throw new BridgeFailure('invalid_args', '{items, loop: off|one|all, speed: 0.5|1|2}');
  }
  if (!value.items.every((i) => motionID(i) !== null)) throw new BridgeFailure('invalid_args', 'items: action ids of 1-64 bytes');
  return { items: value.items as string[], loop: value.loop as Playlist['loop'], speed: value.speed };
}
