// The motion, MMD, outfit and model imports' rules: which files the panels offer, the tools' command lines after the script, their result and failure lines.
import { type MmdImportPlan, type MmdScan, MOTION_EXTENSIONS } from '../../../../protocol/ui-bridge/motion.mts';
import { baseName } from '../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from './bridge.ts';
import { MotionFailureError, motionTitle, resultLine, toolFailure } from './character.ts';
import { isObject } from './json.ts';

type Json = Record<string, unknown>;

/** motion/zip_import.py AUDIO. */
export const BGM_EXTENSIONS = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'aif', 'aiff'];

/** NSString `pathExtension`, lowercased: none for a name that only starts with a dot. */
export const extensionOf = (path: string): string => {
  const name = baseName(path), dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

interface MotionFiles { source: string; extras: string[]; asksBgm: boolean }

/** The panel's choice: the first file is the source. Only a single file asks for a BGM. A file of a type the panel did not offer
 *  is `unsupported_format`. */
export function motionFiles(paths: string[], motion: string[]): MotionFiles {
  const wrong = paths.find((p) => !motion.includes(extensionOf(p)));
  if (wrong !== undefined) throw new MotionFailureError({ reason: 'unsupported_format', detail: baseName(wrong) });
  const [source, ...extras] = paths as [string, ...string[]];
  return { source, extras, asksBgm: extras.length === 0 };
}

/** The source file's name without its extension. */
export function motionImportTitle(source: string): string {
  const name = baseName(source), dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

export function motionImportArgs(library: string, character: string, source: string, extras: string[], bgm: string | null): string[] {
  return ['import', '--library', library, '--character', character, '--source', source, ...extras.flatMap((e) => ['--extra', e]),
    ...(bgm === null ? [] : ['--bgm', bgm])];
}

const noResult = (line: string, tool = 'motion_tool') =>
  new MotionFailureError({ reason: 'internal', detail: `${tool} printed no result: ${line}` });

/** The action of a motion_tool import or mmd-media result line, as `character.importMotion` and `mmd.importScan` send it. */
export function importedMotion(line: string): Json {
  const o = resultLine(line);
  if (o.ok !== true) throw noResult(line);
  const action = o.action as Json;
  return { id: action.id, title: action.title, durationS: action.duration_s, hasBgm: action.has_bgm, format: o.format ?? 'vmd',
    warnings: o.warnings ?? [] };
}

/** MMD files the import panel offers: VMD, a ZIP of them, and the music. */
export const MMD_SCAN_EXTENSIONS = ['vmd', 'zip', ...BGM_EXTENSIONS];

/** motion_tool mmd-scan: the first chosen path is the source, the rest extras; it unpacks a ZIP into `unpackTo`, which must not exist. */
export function mmdScanArgs(paths: string[], unpackTo: string): string[] {
  return ['mmd-scan', '--source', paths[0]!, ...paths.slice(1).flatMap((p) => ['--extra', p]), '--unpack-to', unpackTo];
}

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const orNull = (ok: (v: unknown) => boolean) => (v: unknown) => v === null || ok(v);
const isString = (v: unknown): v is string => typeof v === 'string';

/** motion_tool mmd-scan's result line, snake_case. */
interface ScanLine {
  ok: boolean; title: string; root: string;
  bodies: { path: string; name: string; label: string; model: string; duration_s: number; place_frame: number | null; has_morph: boolean }[];
  faces: { path: string; name: string; duration_s: number; morphs: number }[];
  cameras: { path: string; name: string; duration_s: number; place_frame: number | null }[];
  audio: { path: string; name: string }[];
  ignored: { name: string; reason: string }[];
  suggested: { body: number; face: number | null; camera: number | null; audio: number | null; bgm_start_s: number | null };
}

/** motion_tool mmd-scan's result line in camelCase. */
export function scannedMmd(line: string): MmdScan {
  const o = resultLine(line) as unknown as ScanLine;
  if (o.ok !== true) throw noResult(line);
  const s = o.suggested;
  return {
    title: o.title, root: o.root,
    bodies: o.bodies.map((b) => ({ path: b.path, name: b.name, label: b.label, model: b.model, durationS: b.duration_s,
      placeFrame: b.place_frame, hasMorph: b.has_morph })),
    faces: o.faces.map((f) => ({ path: f.path, name: f.name, durationS: f.duration_s, morphs: f.morphs })),
    cameras: o.cameras.map((c) => ({ path: c.path, name: c.name, durationS: c.duration_s, placeFrame: c.place_frame })),
    audio: o.audio.map((a) => ({ path: a.path, name: a.name })),
    ignored: o.ignored.map((i) => ({ name: i.name, reason: i.reason })),
    suggested: { body: s.body, face: s.face, camera: s.camera, audio: s.audio, bgmStartS: s.bgm_start_s },
  };
}

/** `mmd.importScan`'s plan against the pending `scan`: one or more distinct bodies with 1–64-character titles, a face, camera
 *  and music of the scan or none, a finite offset or none; trimmed. Anything else is bad_args. */
export function mmdPlanArg(value: unknown, scan: MmdScan): MmdImportPlan {
  const bad = new BridgeFailure('bad_args', 'mmd.importScan');
  if (!isObject(value) || !isString(value.token) || !Array.isArray(value.items) || value.items.length === 0) throw bad;
  const inside = (v: unknown, list: unknown[]) => v === null || (isIndex(v) && v < list.length);
  const items = value.items.map((i: unknown) => {
    const title = isObject(i) ? motionTitle(i.title) : null;
    if (!isObject(i) || title === null || !isIndex(i.body) || i.body >= scan.bodies.length) throw bad;
    return { body: i.body, title };
  });
  const project = motionTitle(value.project);
  if (new Set(items.map((i) => i.body)).size !== items.length || !inside(value.face, scan.faces) || !inside(value.camera, scan.cameras)
    || !inside(value.audio, scan.audio) || !orNull(isNumber)(value.bgmStartS) || project === null) throw bad;
  return { token: value.token, items, face: value.face as number | null, camera: value.camera as number | null,
    audio: value.audio as number | null, bgmStartS: value.bgmStartS as number | null, project };
}

interface MmdImportItem {
  source: string; morph: string | null; camera: string | null; bgm: string | null; bgmStartS: number | null;
  title: string; project: string; role: string;
}

/** motion_tool import of one scanned body; the offset goes only with music. `=` keeps a value that starts with `-` a value. */
export function mmdImportArgs(library: string, character: string, item: MmdImportItem): string[] {
  return ['import', '--library', library, '--character', character, '--source', item.source,
    ...(item.morph === null ? [] : ['--morph', item.morph]), ...(item.camera === null ? [] : ['--camera', item.camera]),
    ...(item.bgm === null ? [] : ['--bgm', item.bgm, ...(item.bgmStartS === null ? [] : [`--bgm-start=${item.bgmStartS}`])]),
    `--title=${item.title}`, `--project=${item.project}`, `--role=${item.role}`];
}

/** motion_tool mmd-media: the entry `action` with new music (`--no-bgm` for none) and its offset. */
export function mmdMediaArgs(library: string, character: string, action: string, bgm: string | null, bgmStartS: number | null): string[] {
  return ['mmd-media', '--library', library, '--character', character, `--action=${action}`,
    ...(bgm === null ? ['--no-bgm'] : ['--bgm', bgm, ...(bgmStartS === null ? [] : [`--bgm-start=${bgmStartS}`])])];
}

export function outfitImportArgs(library: string, character: string, source: string): string[] {
  return ['import', '--library', library, '--character', character, '--source', source];
}

export function outfitRemoveArgs(library: string, character: string, appearance: string): string[] {
  return ['remove', '--library', library, '--character', character, '--appearance', appearance];
}

/** The files that open `character.import` when dropped on her, and those the first-run guide's panel offers. What a file holds is model_tool inspect's to say. */
export const CHARACTER_DROP_EXTENSIONS = ['acchar', 'vrm', 'pmx', 'zip', 'glb', 'gltf', 'fbx'];

/** The files `character.import`'s panel offers. */
export const IMPORT_EXTENSIONS = [...new Set([...CHARACTER_DROP_EXTENSIONS, ...MOTION_EXTENSIONS, ...MMD_SCAN_EXTENSIONS])];

export type HeldKind = 'package' | 'model' | 'motion' | 'dance' | 'outfit';

/** A file whose content model_tool inspect told. */
export interface HeldFile {
  /** Null for nothing known, with the reason in `error`. */
  kind: HeldKind | null;
  /** What it can be imported as besides `kind`. */
  also: HeldKind[];
  /** A model's own fields, also those read before an `error` that keeps it from being imported. */
  model: Json | null;
  error: { code: string; detail: string } | null;
}

export function inspectArgs(library: string, scratch: string, source: string, member: string | null, base: string | null): string[] {
  return ['inspect', source, '--library', library, '--scratch', scratch, ...(member === null ? [] : [`--member=${member}`]),
    ...(base === null ? [] : [`--character=${base}`])];
}

/** model_tool inspect's result line in camelCase; `picture` turns the path of the thumbnail into what the page shows. */
export function inspectedFile(line: string, picture: (path: string) => string): HeldFile {
  const o = resultLine(line, 'model_tool');
  const kind = o.kind as HeldKind | null, error = (o.error ?? null) as HeldFile['error'];
  if (kind !== 'model') return { kind, also: [], model: null, error };
  const { may_change: mayChange, thumbnail, ...info } = o.info as Json;
  return { kind, also: (o.also ?? []) as HeldKind[], error, model: { format: o.format, members: o.members, member: o.member,
    info: { ...info, mayChange, thumbnail: isString(thumbnail) ? picture(thumbnail) : null }, body: o.body, leftOut: o.left_out,
    missingTextures: o.missing_textures, triangles: o.triangles, bytes: o.bytes, bases: o.bases, base: o.base } };
}

/** What character_tool check's `row`, asked with a scratch directory, tells of a package beside its relation to the installed one. The
 *  package's own words are strings to the page whatever its files hold in their place. */
export function heldPackage(row: Json, picture: (path: string) => string): Json {
  const shown = (path: unknown) => (isString(path) ? picture(path) : null);
  const text = (v: unknown) => (isString(v) ? v : null), said = (v: unknown) => text(v) ?? '';
  const origin = isObject(row.origin) ? { ...row.origin, author: text(row.origin.author), version: text(row.origin.version) } : null;
  return { head: shown(row.head), portrait: shown(row.portrait),
    profile: (row.profile as Json[]).map((f) => ({ key: said(f.key), label: said(f.label), value: text(f.value) })),
    appearances: (row.appearances as Json[]).map((a) => ({ id: said(a.id), name: text(a.name) })), motions: row.motions, expressions: row.expressions,
    voiceLanguages: (row.voice_languages as unknown[]).filter(isString), persona: said(row.persona), bytes: row.bytes, origin };
}

/** The new character `name` from a model file, or the installed character `rebuild` again from the source the library keeps of it. */
export function convertArgs(library: string, scratch: string, out: string, base: string,
  from: { source: string; member: string; name: string } | { rebuild: string }): string[] {
  const common = ['--library', library, '--scratch', scratch, '--out', out, `--base=${base}`];
  return 'rebuild' in from ? ['rebuild', from.rebuild, ...common] : ['build', from.source, ...common, `--member=${from.member}`, `--name=${from.name}`];
}

interface ConvertedModel { character: string; name: string; package: string; model: string; leftOut: string[] }

export function convertedModel(line: string): ConvertedModel {
  const o = resultLine(line, 'model_tool');
  if (o.ok !== true) throw noResult(line, 'model_tool');
  return { character: o.character as string, name: o.name as string, package: o.package as string, model: o.model as string,
    leftOut: o.left_out as string[] };
}

interface ImportedOutfit { id: string; name: string; warnings: string[] }

export function importedOutfit(line: string): ImportedOutfit {
  const o = resultLine(line, 'outfit_tool');
  if (o.ok !== true) throw noResult(line, 'outfit_tool');
  const appearance = o.appearance as { id: string; name: string };
  return { id: appearance.id, name: appearance.name, warnings: (o.warnings ?? []) as string[] };
}

/** outfit_tool's last stderr line `{reason, detail}` with any reason, else `internal` with the stderr's end; an import's detail
 *  starts with the mod folder's name, which outfit_tool's does not say. */
export function outfitFailure(stderr: string, folder: string | null): BridgeFailure {
  const failure = toolFailure(stderr, null);
  return new BridgeFailure(failure.reason, folder === null ? failure.detail : `${folder}: ${failure.detail}`);
}
