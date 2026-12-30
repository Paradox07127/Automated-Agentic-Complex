// The motion, MMD and model imports' rules: which files the panels offer, and the tools' result lines in camelCase.
import { type MmdImportPlan, type MmdMedia, type MmdScan, type MmdSong, MARKS_MAX, MOTION_EXTENSIONS, VOCAL_VOLUME_MAX } from '../../../../protocol/ui-bridge/motion.mts';
import type { ImportedMotion } from '../../../../web/src/bridge/protocol.ts';
import { baseName } from '../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from './bridge.ts';
import { motionTitle } from './character.ts';
import { finite, isObject } from './json.ts';

type Json = Record<string, unknown>;

/** motion/zip_import.py AUDIO. */
export const BGM_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'];

/** motion/lyrics.py FILES. */
export const LYRICS_EXTENSIONS = ['lrc', 'srt', 'ass', 'ssa'];

/** NSString `pathExtension`, lowercased: none for a name that only starts with a dot. */
export const extensionOf = (path: string): string => {
  const name = baseName(path), dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/** The source file's name without its extension. */
export function motionImportTitle(source: string): string {
  const name = baseName(source), dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The action of a motion_tool import, as `character.import` sends it. */
export function importedMotion(o: Json): ImportedMotion {
  const action = o.action as Json;
  return { id: action.id, title: action.title, durationS: action.duration_s, hasBgm: action.has_bgm, format: o.format,
    warnings: o.warnings ?? [] } as ImportedMotion;
}

/** A song of dance_tool's import or media result, as `mmd.importScan` and `mmd.setMedia` send it. */
export function importedDance(o: Json): ImportedMotion {
  return { id: o.id, title: o.title, durationS: o.duration_s, hasBgm: o.has_bgm, format: 'vmd', warnings: o.warnings,
    ...(isString(o.stage_error) && { stageError: o.stage_error }), stageLeftOut: o.stage_left_out, fontsMissing: o.fonts_missing } as ImportedMotion;
}

/** MMD files the import panel offers: VMD, the model of a stage, a ZIP of them, and the music; on the dance page the lyrics too. */
export const MMD_SCAN_EXTENSIONS = ['vmd', 'pmx', 'zip', ...BGM_EXTENSIONS];

const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isVolume = (v: unknown) => finite(v) && v >= 0 && v <= VOCAL_VOLUME_MAX;
const isString = (v: unknown): v is string => typeof v === 'string';

/** dance_tool scan's result line. */
interface ScannedSong {
  title: string;
  bodies: { path: string; name: string; label: string; model: string; duration_s: number; place_frame: number | null; has_morph: boolean }[];
  faces: { path: string; name: string; duration_s: number; morphs: number }[];
  cameras: { path: string; name: string; duration_s: number; place_frame: number | null }[];
  audio: { path: string; name: string }[];
  stages: MmdSong['stages'];
  lyrics: { path: string; name: string }[];
  suggested: { body: number; media: { face: number | null; camera: number | null; stage: number | null; audio: number | null; vocal: number | null; lyrics: number | null; bgm_start_s: number | null }[] };
}

export function scannedMmd(line: Json): MmdScan {
  const { songs, ignored } = line as unknown as { songs: ScannedSong[]; ignored: MmdScan['ignored'] };
  return { songs: songs.map(scannedSong), ignored };
}

function scannedSong(o: ScannedSong): MmdSong {
  return {
    title: o.title,
    bodies: o.bodies.map(({ duration_s: durationS, place_frame: placeFrame, has_morph: hasMorph, ...b }) => ({ ...b, durationS, placeFrame, hasMorph })),
    faces: o.faces.map(({ duration_s: durationS, ...f }) => ({ ...f, durationS })),
    cameras: o.cameras.map(({ duration_s: durationS, place_frame: placeFrame, ...c }) => ({ ...c, durationS, placeFrame })),
    audio: o.audio,
    stages: o.stages,
    lyrics: o.lyrics,
    suggested: { body: o.suggested.body, media: o.suggested.media.map(({ bgm_start_s: bgmStartS, ...m }) => ({ ...m, bgmStartS })) },
  };
}

/** `mmd.importScan`'s plan against the pending `scan`: one or more distinct songs, of each one or more distinct bodies with
 *  1–64-character titles, distinct faces, a camera, a stage and music of the song or none, a finite offset or none, a vocal over the music or none, lyrics of the song or none; trimmed. Anything else is bad_args. */
export function mmdPlanArg(value: unknown, scan: MmdScan): MmdImportPlan {
  const bad = new BridgeFailure('bad_args', 'mmd.importScan');
  if (!isObject(value) || !Array.isArray(value.songs) || value.songs.length === 0) throw bad;
  const songs = value.songs.map((s: unknown) => songPlan(s, scan, bad));
  if (new Set(songs.map((s) => s.song)).size !== songs.length) throw bad;
  return { token: value.token as string, songs };
}

function songPlan(value: unknown, { songs }: MmdScan, bad: BridgeFailure): MmdImportPlan['songs'][number] {
  const scan = isObject(value) && isIndex(value.song) ? songs[value.song] : undefined;
  if (scan === undefined || !isObject(value) || !Array.isArray(value.items) || value.items.length === 0) throw bad;
  const inside = (v: unknown, list: unknown[]) => v === null || (isIndex(v) && v < list.length);
  const items = value.items.map((i: unknown) => {
    const title = isObject(i) ? motionTitle(i.title) : null;
    if (!isObject(i) || title === null || !isIndex(i.body) || i.body >= scan.bodies.length || !Array.isArray(i.faces) || new Set(i.faces).size !== i.faces.length
      || !i.faces.every((f) => isIndex(f) && f < scan.faces.length) || !inside(i.camera, scan.cameras) || !inside(i.stage, scan.stages) || !inside(i.audio, scan.audio)
      || !(i.bgmStartS === null || finite(i.bgmStartS))) throw bad;
    const { vocal, lyrics } = i;
    if (vocal !== null && !(isObject(vocal) && i.audio !== null && isIndex(vocal.audio) && vocal.audio < scan.audio.length
      && (vocal.offsetS === null || finite(vocal.offsetS)) && isVolume(vocal.volume))) throw bad;
    if (lyrics !== null && !(isObject(lyrics) && isIndex(lyrics.file) && lyrics.file < scan.lyrics.length && (lyrics.offsetS === null || finite(lyrics.offsetS)))) throw bad;
    return { body: i.body, title, faces: i.faces as number[], camera: i.camera as number | null, stage: i.stage as number | null, audio: i.audio as number | null, bgmStartS: i.bgmStartS as number | null,
      vocal, lyrics } as MmdImportPlan['songs'][number]['items'][number];
  });
  const project = motionTitle(value.project);
  if (new Set(items.map((i) => i.body)).size !== items.length || project === null) throw bad;
  return { song: value.song as number, items, project };
}

/** `mmd.setMedia`'s change: some of a music and a vocal, each null or some of a file `picked` has, a finite offset and, for the vocal, a volume, of
 *  a stage, null or a file `stages` has, of lyrics, null or some of a file `picked` has, a finite offset and whether they show, and of whether the
 *  dance's own camera is used, how its feet are set, what of it she dances, how much of its face she shows and its marks. */
export function mmdMediaArg(value: unknown, picked: ReadonlyMap<string, unknown>, stages: ReadonlyMap<string, unknown>): MmdMedia {
  const known = (v: unknown, keys: readonly string[]): v is Json => isObject(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => keys.includes(k));
  const track = (v: unknown, keys: readonly string[]) => v === undefined || v === null || known(v, keys)
    && (v.file === undefined || picked.has(v.file as string)) && (v.offsetS === undefined || finite(v.offsetS)) && (v.volume === undefined || isVolume(v.volume))
    && (v.shown === undefined || typeof v.shown === 'boolean');
  const isTrim = (v: unknown) => v === undefined || v === null || (isObject(v) && finite(v.from) && finite(v.to) && v.from >= 0 && v.from < v.to);
  const areMarks = (v: unknown) => v === undefined || (Array.isArray(v) && v.length <= MARKS_MAX
    && v.every((m) => isObject(m) && finite(m.t) && m.t >= 0 && typeof m.name === 'string' && (m.name === '' || motionTitle(m.name) === m.name)));
  const stage = (v: unknown) => v === undefined || v === null || (known(v, ['file']) && stages.has(v.file as string));
  if (!known(value, ['bgm', 'vocal', 'stage', 'lyrics', 'useCamera', 'footIk', 'trim', 'faceWeight', 'marks']) || !stage(value.stage) || !track(value.bgm, ['file', 'offsetS']) || !track(value.vocal, ['file', 'offsetS', 'volume'])
    || !track(value.lyrics, ['file', 'offsetS', 'shown']) || !(value.useCamera === undefined || typeof value.useCamera === 'boolean')
    || !(value.footIk === undefined || value.footIk === 'file' || value.footIk === 'off')
    || !isTrim(value.trim) || !(value.faceWeight === undefined || (finite(value.faceWeight) && value.faceWeight >= 0 && value.faceWeight <= 1)) || !areMarks(value.marks)) {
    throw new BridgeFailure('bad_args', 'mmd.setMedia');
  }
  return value as MmdMedia;
}

/** The files that open `character.import` when dropped on her, and those the first-run guide's panel offers. What a file holds is model_tool inspect's to say. */
export const CHARACTER_DROP_EXTENSIONS = ['acchar', 'vrm', 'pmx', 'zip', 'glb', 'gltf', 'fbx'];

/** The files `character.import`'s panel offers. */
export const IMPORT_EXTENSIONS = [...new Set([...CHARACTER_DROP_EXTENSIONS, ...MOTION_EXTENSIONS, ...MMD_SCAN_EXTENSIONS])];

type HeldKind = 'package' | 'model' | 'motion' | 'dance' | 'outfit';

/** A file whose content model_tool inspect told. */
export interface HeldFile {
  /** Null for nothing known, with the reason in `error`. */
  kind: HeldKind | null;
  /** What it can be imported as besides `kind`. */
  also: HeldKind[];
  /** A model's own fields, also those read before an `error` that keeps it from being imported. */
  model: Json | null;
  error: { code: string; detail: string } | null;
  /** The motions of a file that holds several. */
  takes?: { index: number; name: string; durationS: number }[];
}

export type Picture = (path: unknown) => Promise<string | null>;

/** model_tool inspect's result; `picture` turns the path of the thumbnail into what the page shows. */
export async function inspectedFile(o: Json, picture: Picture): Promise<HeldFile> {
  const kind = o.kind as HeldKind | null, also = (o.also ?? []) as HeldKind[], error = (o.error ?? null) as HeldFile['error'];
  const takes = (o.takes as Json[] | undefined)?.map((x) => ({ index: x.index as number, name: x.name as string, durationS: x.duration_s as number }));
  const several = takes && { takes };
  if (kind !== 'model') return { kind, also, model: null, error, ...several };
  const { may_change: mayChange, thumbnail, ...info } = o.info as Json;
  return { kind, also, error, ...several, model: { format: o.format, members: o.members, member: o.member,
    info: { ...info, mayChange, thumbnail: await picture(thumbnail) }, body: o.body, leftOut: o.left_out,
    missingTextures: o.missing_textures, bytes: o.bytes, bases: o.bases, base: o.base } };
}

/** What character_tool check's `row`, asked with a scratch directory, tells of a package beside its relation to the installed one. The
 *  package's own words are strings to the page whatever its files hold in their place. */
export async function heldPackage(row: Json, picture: Picture): Promise<Json> {
  const text = (v: unknown) => (isString(v) ? v : null), said = (v: unknown) => text(v) ?? '';
  const origin = isObject(row.origin) ? { ...row.origin, author: text(row.origin.author), version: text(row.origin.version) } : null;
  return { head: await picture(row.head), portrait: await picture(row.portrait),
    profile: (row.profile as Json[]).map((f) => ({ key: said(f.key), label: said(f.label), value: text(f.value) })),
    appearances: (row.appearances as Json[]).map((a) => ({ id: said(a.id), name: text(a.name) })), motions: row.motions, expressions: row.expressions,
    voiceLanguages: (row.voice_languages as unknown[]).filter(isString), persona: said(row.persona), bytes: row.bytes, origin };
}
