// `character.*` and `mmd.*`: the roster with its art, switching, the imported motions, the playlist in
// config.json, package import, motion, MMD and outfit import, the shared MMD library's list and its bake into the current
// character, her expressions; `motion.tryGenerate`; `voice.importPack`. The previews are not here.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, type Failure, MAX_DETAIL } from '../../common/c3.ts';
import { recordError } from '../log.ts';
import {
  type ArtKind, artReference, characterEntry, decodePlaylists, importedMotions, mmdEntries, type MotionFailure,
  MotionFailureError, motionID, motionReply, motionTitle, playlistArg, resultLine, toolFailure,
} from '../../common/character.ts';
import { silentSource } from '../../common/feed.ts';
import { type ImportKind, type ImportProgress, ImportTracker } from '../../common/import-state.ts';
import { isObject } from '../../common/json.ts';
import { MMD_SYNC_IDLE, MmdSync, mmdSyncArgs, mmdSyncResult } from '../../common/mmd-sync.ts';
import {
  BGM_EXTENSIONS, firstMissingComponent, importedMotion, importedOutfit, mediaChanged, MMD_SCAN_EXTENSIONS, mmdImportArgs, mmdMediaArgs,
  mmdPlanArg, type MmdScan, mmdScanArgs, MOTION_EXTENSIONS, motionFiles, motionImportArgs, motionImportTitle, outfitFailure,
  outfitImportArgs, outfitRemoveArgs, pickerExtensions, scannedMmd,
} from '../../common/imports.ts';
import { PushSource } from '../../common/push.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import { type AgentdClient, NotSentError } from '../agentd/client.ts';
import type { LivePosePayload } from '../renderer/link.ts';
import { saveLastAppearance } from '../placement/store.ts';
import { filesOrFolderProperties } from '../platform/index.ts';
import { lastAppearance } from '../renderer/looks.ts';
import {
  type CatalogEntry, containedPackagePath, containedRealPath, loadCatalogCharacter, readCatalogDocument, readCatalogEntry, readJsonObject,
} from '../catalog.ts';
import type { Ops, OpsContext, ToolResult } from './context.ts';
import { watch } from './events.ts';
import { holdingMotions, reloadAvatar } from './holding.ts';
import { readObject, writeObject } from './settings.ts';

const NOT_LINKED = '角色渲染进程尚未连接';
const NO_LINK = '角色渲染进程未连接（配置异常）';
const NO_LIBRARY = '未配置角色库目录';
/** Said when the character a page meant is no longer the current one. */
const CHANGED = '当前角色已切换，本次修改未生效';
const CLEANUP_PATH = '/memory?scope=uninstalled_character';
const CATALOG_SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
const IMPORT_CONFIRMATION = /^[0-9a-f]{64}\.[0-9a-f]{64}$/;
const STALE_PACKAGE_CHECK = '识别结果已失效，请重新导入';
const CLEANUP_INTENT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function cleanupReply(body: unknown) {
  if (!isObject(body) || typeof body.id !== 'string' || typeof body.intent !== 'string' || !CLEANUP_INTENT.test(body.intent)) return null;
  const { id, intent, stage, detail, error } = body;
  if (stage !== 'facts' && stage !== 'state' && stage !== 'complete' && stage !== 'superseded') return null;
  const message = typeof detail === 'string' ? detail : typeof error === 'string' ? error : undefined;
  return { id, intent, stage, ...(message !== undefined && { detail: message }) };
}

/** The character a page names: a 1–64-byte id, else null. */
const characterArg = (v: unknown): string | null => motionID(v);

/** The open panels the imports ask with; the tests answer without one. */
export interface ImportPicker {
  /** The chosen files; empty when cancelled. */
  files(o: { title: string; message: string; extensions: string[]; multiple: boolean }): Promise<string[]>;
  /** The chosen folder; null when cancelled. */
  folder(o: { title: string; message: string }): Promise<string | null>;
  /** Files, folders or both where one panel takes both, else files or a folder as `folder` says; empty when cancelled. */
  filesOrFolder(o: { title: string; message: string; extensions: string[]; folder: boolean }): Promise<string[]>;
  /** The file to write, `name` suggested; null when cancelled. */
  saveAs(o: { title: string; name: string }): Promise<string | null>;
}

/** Electron's open panel, on the focused window when there is one. */
async function openPanel(title: string, message: string, properties: ('openFile' | 'openDirectory' | 'multiSelections')[],
  extensions?: string[]): Promise<string[]> {
  const { BrowserWindow, dialog } = await import('electron');
  const options = { title, message, properties, filters: extensions && [{ name: title, extensions }] };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

export const electronPicker: ImportPicker = {
  files: (o) => openPanel(o.title, o.message, o.multiple ? ['openFile', 'multiSelections'] : ['openFile'], o.extensions),
  folder: async (o) => (await openPanel(o.title, o.message, ['openDirectory']))[0] ?? null,
  filesOrFolder: (o) => openPanel(o.title, o.message, filesOrFolderProperties(o.folder), o.extensions),
  saveAs: async (o) => {
    const { BrowserWindow, dialog } = await import('electron');
    const options = { title: o.title, defaultPath: o.name };
    const window = BrowserWindow.getFocusedWindow();
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return result.canceled || !result.filePath ? null : result.filePath;
  },
};

interface Imports { tracker: ImportTracker; events: PushSource }
const importsByContext = new WeakMap<OpsContext, Imports>();

/** One per ops context, shared by `characterOps` and `mmdOps`. */
function imports(ctx: OpsContext): Imports {
  let found = importsByContext.get(ctx);
  if (found === undefined) {
    const events = new PushSource('import');
    found = { tracker: new ImportTracker((state) => events.send(state)), events };
    importsByContext.set(ctx, found);
  }
  return found;
}

/** The `缺 … 组件` detail the import panels are not opened with; null for none. */
function missingComponent(ctx: OpsContext): string | null {
  const id = firstMissingComponent(readObject(ctx.config.path).missing_components);
  return id === null ? null : `缺 ${id} 组件`;
}

/** A thrown failure as motion_tool's `{reason, detail}`. */
function motionFailure(e: unknown): MotionFailure {
  if (e instanceof MotionFailureError) return e.failure;
  if (e instanceof BridgeFailure) return { reason: e.code, detail: e.detail };
  return { reason: 'internal', detail: e instanceof Error ? e.message : String(e) };
}

/** Direct motion_tool import on the current character while the switch is held, then the renderer restarts. */
async function importMotionWithFiles(
  ctx: OpsContext,
  kind: ImportKind,
  noLibrary: string,
  chooseFiles: () => Promise<{ source: string; extras: string[]; bgm: string | null } | null>,
): Promise<Record<string, unknown>> {
  try {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new MotionFailureError({ reason: 'internal', detail: noLibrary });
    if (!link || !sw) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK });
    return await holdingMotions(link, sw, async (character) => {
      ctx.mmdSync?.sync.checkIdle();
      const missing = missingComponent(ctx);
      if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
      const chosen = await chooseFiles();
      if (chosen === null) return { ok: false, reason: 'cancelled' };
      const action = await imports(ctx).tracker.run(kind, motionImportTitle(chosen.source), async (progress) => {
        const host = validationHost(ctx, (detail) => new MotionFailureError({ reason: 'validate_failed', detail }));
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
          motionImportArgs(dirname(catalog), character, chosen.source, chosen.extras, chosen.bgm, host), progress);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return importedMotion(last);
      }, () => reloadAvatar(ctx, link));
      return { ok: true, action };
    }) as Record<string, unknown>;
  } catch (e) {
    return motionReply(motionFailure(e), false);
  }
}

/** Direct motion import for files dropped onto the avatar without going through picker dialogs. */
export function importDroppedMotion(
  ctx: OpsContext,
  files: { source: string; extras: string[]; bgm: string | null },
): Promise<Record<string, unknown>> {
  return importMotionWithFiles(ctx, 'motion', NO_LIBRARY, async () => files);
}

/** The panels and motion_tool import on the current character while
 *  the switch is held, then the renderer restarts. `noLibrary` is the detail without a
 *  library. */
function importMotion(ctx: OpsContext, picker: ImportPicker, kind: ImportKind, motion: string[], message: string,
  noLibrary: string): Promise<Record<string, unknown>> {
  return importMotionWithFiles(ctx, kind, noLibrary, async () => {
    const paths = await picker.files({ title: '导入动作', message, extensions: pickerExtensions(motion), multiple: true });
    if (paths.length === 0) return null;
    const files = motionFiles(paths, motion);
    // Cancelling the BGM panel imports without BGM.
    const bgm = files.asksBgm ? (await picker.files({ title: '选择背景音乐', message: '可选：和动作一起播放的音频；取消则不带背景音乐导入',
      extensions: BGM_EXTENSIONS, multiple: false }))[0] ?? null : null;
    return { source: files.source, extras: files.extras, bgm };
  });
}

/** The validation host, its failure made by `failed`. */
function validationHost(ctx: OpsContext, failed: (detail: string) => Error): string {
  try {
    return ctx.library!.validationHost();
  } catch (e) {
    throw failed(e instanceof Error ? e.message : String(e));
  }
}

/** `importOutfit` and `removeOutfit`: `body` on the current character while the switch is held; every failure is a BridgeFailure
 *  with outfit_tool's reason. With `expected`, `character_changed` when another character is current. */
async function onOutfit<T>(ctx: OpsContext, expected: string | null,
  body: (library: string, character: string, link: NonNullable<OpsContext['avatar']>) => Promise<T>): Promise<T> {
  try {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new BridgeFailure('internal', NO_LIBRARY);
    if (!link || !sw) throw new BridgeFailure('internal', NO_LINK);
    return await holdingMotions(link, sw, (character) => {
      if (expected !== null && character !== expected) throw new BridgeFailure('character_changed', CHANGED);
      return body(dirname(catalog), character, link);
    });
  } catch (e) {
    if (e instanceof BridgeFailure) throw e;
    throw new BridgeFailure('internal', e instanceof Error ? e.message : String(e));
  }
}

/** agentd's character (`GET /state`); while agentd does not answer, the switch's current one. Null for none. */
async function currentCharacter(ctx: OpsContext): Promise<string | null> {
  try {
    const reply = await ctx.agentd?.json('GET', '/state');
    if (reply?.status === 200) {
      const character = reply.body?.character;
      if (typeof character === 'string' || character === null) return character;
    }
  } catch { /* falls back */ }
  return ctx.switcher?.current ?? null;
}

/** The logical bytes of every file under a package directory; `changed` when a file went away during the scan. */
async function measurePackage(dir: string): Promise<{ bytes: number; changed: boolean }> {
  let bytes = 0, changed = false;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const st = await lstat(join(e.parentPath, e.name)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (st?.isFile() === true) bytes += st.size;
    else changed = true;
  }
  return { bytes, changed };
}

/** The directory of the library's `current.json`, which the tools take as `--library`. */
function libraryDir(ctx: OpsContext): string {
  if (!ctx.library?.catalog) throw new MotionFailureError({ reason: 'internal', detail: '没有配置角色目录' });
  return dirname(ctx.library.catalog);
}

/** The current character's appearances and the layers of the one she wears, as the renderer
 *  reported them, an imported appearance with the warnings of its import report in the package at `pkg`; nothing while it
 *  shows another character. */
function looksOf(ctx: OpsContext, id: string, pkg: string): Record<string, unknown> {
  const avatar = ctx.avatar;
  if (!avatar || avatar.currentCharacter !== id) return {};
  const worn = avatar.currentAppearance;
  const layers = avatar.layers.filter((l) => l.appearances === undefined || (worn !== null && l.appearances.includes(worn)))
    .map((l) => ({ id: l.id, name: l.name, visible: !avatar.hiddenLayers.includes(l.id) }));
  const appearances = avatar.appearances.map((a) => ({ id: a.id, name: a.name, desc: a.desc ?? '', ...(a.kind !== undefined ? { kind: a.kind } : {}),
    ...(a.kind === 'imported' ? { warnings: importWarnings(pkg, a.id) } : {}) }));
  return { appearances, ...(layers.length > 0 ? { layers } : {}) };
}

/** `warnings` of import_outfit's report on appearance `id` in the package at `pkg`; throws when it cannot be read. */
function importWarnings(pkg: string, id: string): string[] {
  const warnings = readJsonObject(containedPackagePath(pkg, `provenance/outfit-${id}.json`)).warnings;
  if (!Array.isArray(warnings) || !warnings.every((w) => typeof w === 'string')) throw new Error(`bad_outfit_report: ${id}`);
  return warnings;
}

/** Resolves `kind` art inside `pkgDir` from a parsed `character.json` object; null when absent, escaping, or size-mismatched. */
function resolveArtFile(pkgDir: string, definition: Record<string, unknown>, kind: ArtKind): string | null {
  try {
    const ref = artReference(definition, kind);
    if (ref === null) return null;
    const file = containedPackagePath(pkgDir, ref.file);
    return lstatSync(file).size === ref.byteCount ? file : null;
  } catch {
    return null;
  }
}

/** The package file behind `characters/<id>/<kind>.png` as CharacterPackage.resolve finds it
 *  (a listed reference, inside the package with no symbolic link on the way, of its size); null for an unknown id
 *  or a missing or refused file. */
export function characterArt(catalog: string, id: string, kind: ArtKind): string | null {
  try {
    const character = loadCatalogCharacter(catalog, id, { strictSymlinks: true });
    return character === null ? null : resolveArtFile(character.pkgDir, character.json, kind);
  } catch {
    return null;
  }
}

/** The package's presentation document for id (from its native bundle) and the document's path in the package; null for a package
 *  without a native bundle or one that does not list id. */
function presentationOf(root: string, def: Record<string, unknown>, id: string): { file: string; doc: Record<string, unknown> } | null {
  const read = (file: string) => readJsonObject(containedRealPath(root, file));
  const render = isObject(def.components) ? def.components.render : undefined;
  const bundleFile = isObject(render) ? fileOf(render.native_bundle) : null;
  if (bundleFile === null) return null;
  const roles = read(bundleFile).characters;
  const packRef = fileOf((Array.isArray(roles) ? roles : []).find((c: unknown) => isObject(c) && c.id === id)?.presentation);
  if (packRef === null) return null;
  const file = posix.join(posix.dirname(bundleFile), packRef);
  return { file, doc: read(file) };
}

const fileOf = (ref: unknown) => (isObject(ref) && typeof ref.file === 'string' ? ref.file : null);

/** Whether the presentation document lists `interaction/stage.json` (the showcase the renderer draws in fullscreen). */
function hasStage(root: string, def: Record<string, unknown>, id: string): boolean {
  const interaction = presentationOf(root, def, id)?.doc.interaction;
  return isObject(interaction) && Array.isArray(interaction.data) && interaction.data.some((d: unknown) => fileOf(d) === 'stage.json');
}

/** The emotion poses of the package's `animation/expression-availability.json` (beside its presentation document) that her face can show, as
 *  `{id: pose name, name: its emotion key}` in its order; none for a package without a native bundle or the file, or an id the catalog does not list. */
export function packageExpressions(catalog: string, id: string): { id: string; name: string }[] {
  const character = loadCatalogCharacter(catalog, id, { realpath: true });
  if (character === null) return [];
  const { pkgDir: root, json: def } = character;
  const presentation = presentationOf(root, def, id);
  if (presentation === null) return [];
  const animation = presentation.doc.animation;
  const data = isObject(animation) && Array.isArray(animation.data) ? animation.data : [];
  const ref = fileOf(data.find((d: unknown) => fileOf(d) === 'expression-availability.json'));
  if (ref === null) return [];
  const poses = readJsonObject(containedRealPath(root, posix.join(posix.dirname(presentation.file), 'animation', ref))).poses;
  return (Array.isArray(poses) ? poses : []).flatMap((p: unknown) => {
    if (!isObject(p) || p.adaptable !== true || typeof p.name !== 'string') return [];
    const at = p.name.indexOf(EMOTION);
    return at < 0 ? [] : [{ id: p.name, name: p.name.slice(at + EMOTION.length) }];
  });
}

/** The infix of an emotion pose's name (`data_facialmorph_emotion_happym`); the other poses are mouth shapes and gaze. */
const EMOTION = '_emotion_';

/** `motion.tryGenerate`'s prompt limit in characters: agentd's performer.PROMPT_MAX. */
const PROMPT_MAX = 300;

/** character_tool `check`'s relation of a package to the installed one of its id. */
export type PackageRelation = 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content' | 'damaged';
const RELATIONS: readonly string[] = ['new', 'newer', 'older', 'same', 'same_version_different_content', 'damaged'];

/** One package found by `character_tool check`. The confirmation stays in the shell. */
type PackageCandidate = { index: number; source: string; file: string } & ({ id: string; name: string; incomingVersion: string;
  installedVersion: string | null; relation: PackageRelation; confirmation: string } | { error: string });

/** A candidate after `character.importPackage({step: 'install'})`: `reason` is `not_selected`, `same` or `not_replaced` for a
 *  skipped one, the tool's failure for a failed one. */
export interface PackageOutcome { index: number; source: string; name: string; id: string | null;
  outcome: 'installed' | 'skipped' | 'failed'; reason?: string; detail?: string }

/** character_tool exited non-zero; `stderr` is what it printed. */
class ToolError extends Error {
  readonly stderr: string;
  readonly visible: string | null;
  constructor(stderr: string, visible: string | null = null) {
    super(stderr.trim());
    this.stderr = stderr;
    this.visible = visible;
  }
}

/** The catalog's rows, or null when it cannot be read. */
function catalogEntries(catalog: string): CatalogEntry[] | null {
  try { return readCatalogDocument(catalog).entries; } catch { return null; }
}

/** Whether character_tool's error exit still left the catalog in the operation's target state: `id`'s row differs from
 *  `before` and now has definition `sha256`, or is gone for a removal (null). Syncing the catalog's directory can fail after
 *  the catalog was replaced. */
function publishedDespiteError(catalog: string, reply: ToolResult, before: CatalogEntry[] | null, id: string, sha256: string | null): boolean {
  const now = reply.status === 2 && before !== null ? catalogEntries(catalog) : null;
  if (now === null) return false;
  const row = now.find((entry) => entry.id === id);
  const key = (entry: CatalogEntry | undefined) => JSON.stringify([entry?.definition, entry?.definitionRef]);
  return key(row) !== key(before!.find((entry) => entry.id === id))
    && (sha256 === null ? row === undefined : row?.definitionRef?.sha256 === sha256);
}

/** character_tool's failure: its last stderr line `<code>[: <detail>]` (protocol/errors/README.md), else `internal_error` with
 *  the end of its stderr as detail. */
export function packageToolFailure(stderr: string): Failure {
  const text = stderr.replace(/\r\n/g, '\n').trim();
  const m = /^([a-z][a-z0-9_]*)(?:: (.+))?$/s.exec(text.split('\n').at(-1) ?? '');
  if (m !== null) return { code: m[1]!, ...detailField({ detail: m[2] === undefined ? undefined : detailOf(m[2]) }) };
  return { code: 'internal_error', ...detailField({ detail: detailOf([...text].slice(-MAX_DETAIL).join('')) }) };
}

const detailField = (f: { detail?: string | undefined }): { detail?: string } => (f.detail !== undefined ? { detail: f.detail } : {});

/** character_tool `check`'s rows, one per package it found among the picked paths; throws on any other line. */
function checkedPackages(line: string): PackageCandidate[] {
  const bad = () => new Error('character_tool printed no valid package check');
  let rows: unknown;
  try { rows = JSON.parse(line); } catch { throw bad(); }
  if (!Array.isArray(rows)) throw bad();
  return rows.map((row: unknown, index) => {
    if (!isObject(row) || typeof row.source !== 'string') throw bad();
    const source = row.source, file = basename(source);
    if (typeof row.error === 'string') return { index, source, file, error: row.error };
    const { id, name, incoming_version: incoming, installed_version: installed, relation, confirmation } = row;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof incoming !== 'string' || !(installed === null || typeof installed === 'string')
      || typeof relation !== 'string' || !RELATIONS.includes(relation) || typeof confirmation !== 'string'
      || confirmation.length !== 129 || !IMPORT_CONFIRMATION.test(confirmation)) throw bad();
    return { index, source, file, id, name, incomingVersion: incoming, installedVersion: installed, relation: relation as PackageRelation, confirmation };
  });
}

/** agentd refused a voice pack, or its result line says it failed: `reason` is the line's `error` or agentd's error code. */
class VoicePackFailure extends Error {
  readonly reason: string;
  readonly detail: string | undefined;
  constructor(reason: string, detail: unknown) {
    super(reason);
    this.reason = reason;
    this.detail = typeof detail === 'string' ? detail : undefined;
  }
}

/** Seconds `POST /voice/packs` may send nothing: agentd waits up to 60 s for the voice service to start and up to 600 s for it
 *  to check and install the pack. */
const VOICE_PACK_IDLE_TIMEOUT = 720;

/** `POST /voice/packs` of `path` for `character`, its upload shown as 0–0.9 and its install as 0.9–1, never going back; the
 *  result line's pack and binding, else throws VoicePackFailure. */
async function uploadVoicePack(agentd: AgentdClient, path: string, character: string, progress: (p: ImportProgress) => void):
  Promise<{ voiceId: string; version: string; languages: string[]; bound: { voiceId: string; language: string } }> {
  let shown = 0;
  let result: Record<string, unknown> | null = null;
  const { status, body } = await agentd.ndjson('/voice/packs', { path, character }, (line) => {
    if (line.event === 'result') result = line;
    if (line.event !== 'progress' || typeof line.fraction !== 'number') return;
    const f = Math.min(Math.max(line.fraction, 0), 1);
    shown = Math.max(shown, line.stage === 'install' ? 0.9 + 0.1 * f : line.stage === 'upload' ? 0.9 * f : 0);
    progress({ stage: typeof line.stage === 'string' ? line.stage : null, fraction: shown });
  }, VOICE_PACK_IDLE_TIMEOUT);
  if (status !== 200) throw new VoicePackFailure(typeof body?.error === 'string' ? body.error : `HTTP ${status}`, body?.detail);
  const r = result as Record<string, unknown> | null;
  if (r === null) throw new VoicePackFailure('internal_error', 'agentd ended the reply without a result line');
  if (r.ok !== true) throw new VoicePackFailure(typeof r.error === 'string' ? r.error : 'internal_error', r.detail);
  const { voice_id: voiceId, version, languages, bound } = r;
  if (typeof voiceId !== 'string' || typeof version !== 'string' || !Array.isArray(languages) || !languages.every((l) => typeof l === 'string')
    || !isObject(bound) || typeof bound.voice_id !== 'string' || typeof bound.language !== 'string') {
    throw new VoicePackFailure('internal_error', `agentd sent no pack: ${JSON.stringify(r)}`);
  }
  return { voiceId, version, languages, bound: { voiceId: bound.voice_id, language: bound.language } };
}

/** The `{index, replace}` items of an install request; null when it is not a list of them. */
function packagePlan(value: unknown): { index: number; replace: boolean }[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map((v: unknown) => (isObject(v) && Number.isInteger(v.index) && typeof v.replace === 'boolean'
    ? { index: v.index as number, replace: v.replace } : null));
  return items.every((i) => i !== null) ? items as { index: number; replace: boolean }[] : null;
}

export interface ShellMmdSyncOptions {
  /** config.json `character_catalog`. */
  catalog: string;
  /** agentd's tool with its progress lines; `signal` asks it to stop. */
  runTool(script: string, args: string[], progress: (p: ImportProgress) => void, signal: AbortSignal): Promise<ToolResult>;
  /** The Metal host the tools validate with; throws the reason when there is none. */
  validationHost(): string;
  reload(): Promise<void>;
  /** The switch's current character. */
  current(): string | null;
  log(line: string): void;
}

/** The sync index.ts follows the switch's current character with, and the source of `mmd.onSync` (a `sync` stream that
 *  replays the last state). */
export function shellMmdSync(o: ShellMmdSyncOptions): { sync: MmdSync; events: PushSource } {
  const events = new PushSource('sync');
  const sync = new MmdSync({
    run: async (character, progress, signal) => {
      const { last, status, stderr } = await o.runTool('motion_tool.py',
        mmdSyncArgs(dirname(o.catalog), character, o.validationHost()), progress, signal);
      if (status === 0) return mmdSyncResult(last);
      // The next sync needs the library lock a stopped tool holds until it has exited.
      if (signal.aborted) return null;
      throw new MotionFailureError(toolFailure(stderr));
    },
    reload: o.reload, current: o.current, send: (state) => events.send(state), log: o.log,
  });
  return { sync, events };
}

export function characterOps(ctx: OpsContext, picker: ImportPicker = electronPicker): Ops {
  /** One motion_tool run on the current character at a time. */
  let held = false;
  /** The last package check, until its install or the next check. */
  let checked: { token: string; candidates: PackageCandidate[] } | null = null;
  type Damage = { definition: string; selection: string };
  let damaged = new Map<string, Damage>();
  let checkingDamage: Promise<Map<string, Damage>> | null = null;
  /** Package sizes by catalog definition and its sha256, which an install at the same path changes. */
  const packageSizes = new Map<string, Promise<number>>();

  /** `dir`'s size, shared by the reads of one published definition (`key`; null: measured at each read). A scan that saw a
   *  file go away is measured again at the next read. */
  function packageBytes(dir: string, key: string | null): Promise<number> {
    const cached = key === null ? undefined : packageSizes.get(key);
    if (cached !== undefined) return cached;
    const forget = () => { if (key !== null && packageSizes.get(key) === measured) packageSizes.delete(key); };
    const measured: Promise<number> = measurePackage(dir).then(({ bytes, changed }) => {
      if (changed) forget();
      return bytes;
    }, (error: unknown) => {
      forget();
      throw error;
    });
    if (key !== null) packageSizes.set(key, measured);
    return measured;
  }

  /** A single probe for concurrent roster reads. Keeps the CLI's recovery decision separate from art/preview availability. */
  function scanDamage(catalog: string): Promise<Map<string, Damage>> {
    if (checkingDamage) return checkingDamage;
    if (basename(catalog) !== 'current.json' || typeof ctx.library?.runTool !== 'function') return Promise.resolve(new Map());
    checkingDamage = ctx.library.runTool('character_tool.py', ['damage', '--library', dirname(catalog)]).then((reply) => {
      if (reply.status !== 0) throw new ToolError(reply.stderr);
      const rows: unknown = JSON.parse(reply.last);
      if (!Array.isArray(rows)) throw new Error('invalid damage scan');
      return new Map(rows.map((row: unknown) => {
        if (!isObject(row) || characterArg(row.id) === null || typeof row.definition !== 'string' ||
          typeof row.selection !== 'string' || !/^[a-f0-9]{64}$/.test(row.selection)) throw new Error('invalid damage entry');
        return [row.id as string, { definition: row.definition, selection: row.selection }];
      }));
    }).finally(() => { checkingDamage = null; });
    return checkingDamage;
  }

  async function tool(args: string[]): Promise<Record<string, unknown>> {
    const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', args);
    if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
    return resultLine(last);
  }

  function host(): string {
    try {
      return ctx.library!.validationHost();
    } catch (e) {
      throw new MotionFailureError({ reason: 'validate_failed', detail: e instanceof Error ? e.message : String(e) });
    }
  }

  /** `body` on `expected`, as `{ok: true, ...}` or motion_tool's `{ok: false, reason, detail}`; `character_changed` when
   *  another character is current. An edit holds the switch; a read (`edits` false) holds nothing, so a switch need not wait. */
  async function onCurrent(expected: string, edits: boolean, body: (library: string, character: string) => Promise<Record<string, unknown>>):
    Promise<unknown> {
    try {
      const library = libraryDir(ctx);
      const sw = ctx.switcher;
      const current = async () => {
        const character = await currentCharacter(ctx);
        if (character === null) throw new MotionFailureError({ reason: 'internal', detail: NOT_LINKED });
        if (character !== expected) throw new MotionFailureError({ reason: 'character_changed', detail: CHANGED });
        return motionReply(await body(library, character), true);
      };
      if (!edits) return await current();
      if (held || sw?.busy || sw?.held) throw new MotionFailureError({ reason: 'busy', detail: '角色正在切换，或另一个导入还没完成' });
      held = true;
      if (sw) sw.held = true;
      try {
        // Read while held, so no switch can start between the read and the tool.
        return await current();
      } finally {
        held = false;
        if (sw) sw.held = false;
      }
    } catch (e) {
      const failure: MotionFailure = e instanceof MotionFailureError ? e.failure
        : { reason: 'internal', detail: e instanceof Error ? e.message : String(e) };
      return motionReply(failure, false);
    }
  }

  /** The current character; `character_changed` when it is not `expected` (null: any). */
  async function playlistCharacter(expected: string): Promise<string> {
    const character = await currentCharacter(ctx);
    if (character === null) throw new BridgeFailure('failed', NOT_LINKED);
    if (character !== expected) throw new BridgeFailure('character_changed', CHANGED);
    return character;
  }

  /** Agentd finishes only the cleanup recorded by this removal, even if a retry outlives the package. */
  async function forgetCharacter(id: string, intent: string) {
    let detail = '后台未连接或未确认清理结果';
    try {
      if (ctx.agentd) {
        const reply = await ctx.agentd.json('DELETE', `${CLEANUP_PATH}&character=${id}&intent=${intent}`);
        const cleanup = cleanupReply(reply.body);
        if (cleanup?.id === id && cleanup.intent === intent) return cleanup;
        detail = `HTTP ${reply.status}`;
      }
    } catch { /* The request may have completed before the reply was lost. */ }
    return { id, intent, stage: 'unknown' as const, detail };
  }

  async function recoverUninstallCleanups() {
    if (!ctx.agentd || !ctx.library?.catalog) return { ok: true, cleanups: [] };
    try {
      const { status, body } = await ctx.agentd.json('DELETE', CLEANUP_PATH);
      if (status === 200 && Array.isArray(body?.cleanups)) {
        return { ok: true, cleanups: body.cleanups.map(cleanupReply).filter((result) => result !== null) };
      }
      return { ok: false, reason: `HTTP ${status}` };
    } catch {
      return { ok: false, reason: '后台未连接或未确认清理结果' };
    }
  }

  /** A package not imported: a log line and an `import_failed` record. */
  function importFailed(source: string, failure: Failure): void {
    ctx.log(`character import ${source} failed: ${failure.code}${failure.detail !== undefined ? `: ${failure.detail}` : ''}`);
    if (ctx.config.supportDir !== null) {
      recordError(ctx.config.supportDir, { component: 'shell', code: 'import_failed', message: failure.code, ...detailField(failure) });
    }
  }

  async function checkPackages(library: string, folder: boolean): Promise<unknown> {
    const paths = await picker.filesOrFolder({ title: '导入角色',
      message: '选择 .endfield-character 角色包、角色目录里的 character.json、包含 character.json 的目录，或存放多个角色的文件夹；支持多选',
      extensions: ['endfield-character', 'json'],
      folder });
    if (paths.length === 0) return { ok: false, reason: 'cancelled' };
    try {
      // character_tool finds the packages in a picked folder.
      const reply = await ctx.library!.runTool('character_tool.py', ['check', ...paths, '--library', library, '--include-confirmation']);
      if (reply.status !== 0) throw new ToolError(reply.stderr);
      const candidates = checkedPackages(reply.last);
      if (candidates.length === 0) return { ok: false, reason: '所选位置没有角色包' };
      checked = { token: randomUUID(), candidates };
      return { ok: true, token: checked.token, candidates: candidates.map((candidate) => {
        if ('error' in candidate) return candidate;
        const { confirmation: _confirmation, ...visible } = candidate;
        return visible;
      }) };
    } catch (e) {
      const failure = e instanceof ToolError ? packageToolFailure(e.stderr) : { code: 'internal_error', detail: e instanceof Error ? e.message : String(e) };
      importFailed(paths.join(' '), failure);
      return { ok: false, reason: failure.code, ...detailField(failure) };
    }
  }

  /** The picked package's ID when its failed install still published it; a check of the package names its ID and definition. */
  async function pickedPublication(catalog: string, source: string, reply: ToolResult, before: CatalogEntry[] | null): Promise<string | null> {
    if (reply.status !== 2 || before === null) return null;
    const again = await ctx.library!.runTool('character_tool.py', ['check', source, '--library', dirname(catalog), '--include-confirmation']);
    let picked: PackageCandidate | undefined;
    try { picked = again.status === 0 ? checkedPackages(again.last)[0] : undefined; } catch { /* nothing to compare */ }
    if (picked === undefined || 'error' in picked) return null;
    return publishedDespiteError(catalog, reply, before, picked.id, picked.confirmation.split('.')[0]!) ? picked.id : null;
  }

  async function installPackages(catalog: string, token: string, items: { index: number; replace: boolean }[]): Promise<unknown> {
    if (checked === null || checked.token !== token) return { ok: false, reason: STALE_PACKAGE_CHECK };
    const library = dirname(catalog);
    const sw = ctx.switcher;
    const { candidates } = checked;
    const asked = new Map(items.map((i) => [i.index, i.replace]));
    // `install`, else why the candidate is skipped; null for one the check could not read.
    const plan = (c: PackageCandidate) => ('error' in c ? null : !asked.has(c.index) ? 'not_selected' : c.relation === 'same' ? 'same'
      : c.relation !== 'new' && !asked.get(c.index) ? 'not_replaced' : 'install');
    const todo = candidates.filter((c) => plan(c) === 'install');
    const results: PackageOutcome[] = [], replaced: string[] = [];
    const repaired: string[] = [];
    let installed = 0, finished = false, unconfirmed = false;
    const finish = async () => {
      finished = true;
      ctx.library!.rosterChanged();
      ctx.preview?.packagesChanged();
      if (installed === 0) return;
      for (const id of repaired) {
        const recovery = await ctx.library!.recoverRole?.(id, true, hold ?? undefined);
        if (recovery != null) {
          if (!recovery.ok) ctx.log(`character recovery ${id}: ${recovery.reason}`);
          return;
        }
      }
      // A generic child restart resolves the refreshed roster's default again.
      if (unconfirmed) return;
      const current = await currentCharacter(ctx);
      // A renderer stopped for want of a character starts on the new roster; one showing a replaced package, on its new one.
      if (current === null && ctx.supervisor) {
        ctx.log('first character imported: restarting children');
        ctx.supervisor.restart();
        ctx.supervisor.restartAvatar?.();
      } else {
        if (repaired.length > 0 && ctx.supervisor?.state().kind !== 'running') ctx.supervisor?.restart();
        if (repaired.length > 0 && ctx.supervisor && ctx.supervisor.avatar().kind !== 'running') ctx.supervisor.restartAvatar?.();
        else if (current !== null && replaced.includes(current) && ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
      }
    };
    const hold = sw?.hold();
    if (sw && !hold) return { ok: false, reason: '角色正在切换，或另一个导入还没完成' };
    checked = null;
    try {
      for (const c of candidates) {
        const base = { index: c.index, source: c.source, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
        const step = plan(c);
        if ('error' in c) results.push({ ...base, outcome: 'failed', reason: c.error });
        else if (step !== 'install') results.push({ ...base, outcome: 'skipped', reason: step! });
        else {
          const i = todo.indexOf(c), replace = c.relation !== 'new';
          try {
            await imports(ctx).tracker.run('package', `第 ${i + 1}/${todo.length} 个：${c.name}`, async (progress) => {
              // Recheck before copying. The installer verifies this original confirmation again on the staged package and locked target.
              const again = await ctx.library!.runTool('character_tool.py', ['check', c.source, '--library', library, '--include-confirmation']);
              if (again.status !== 0) throw new ToolError(again.stderr);
              const now = checkedPackages(again.last)[0];
              if (now === undefined || 'error' in now || now.confirmation !== c.confirmation) throw new Error(STALE_PACKAGE_CHECK);
              const before = catalogEntries(catalog);
              const reply = await ctx.library!.runTool('character_tool.py', ['install', c.source, '--library', library,
                '--validate-with', ctx.library!.validationHost(), '--confirmation', c.confirmation, ...(replace ? ['--replace'] : []),
                ...(c.relation === 'damaged' ? ['--repair'] : [])], progress);
              if (reply.status !== 0) {
                const published = publishedDespiteError(catalog, reply, before, c.id, c.confirmation.split('.')[0]!);
                throw new ToolError(reply.stderr, published ? c.id : null);
              }
              installed += 1;
              if (c.relation === 'damaged') { repaired.push(c.id); damaged.delete(c.id); }
              if (replace) replaced.push(c.id);
            }, () => (i === todo.length - 1 ? finish() : Promise.resolve()));
            results.push({ ...base, outcome: 'installed' });
          } catch (e) {
            if (!(e instanceof ToolError)) results.push({ ...base, outcome: 'failed', reason: e instanceof Error ? e.message : String(e) });
            else {
              const failure = packageToolFailure(e.stderr);
              importFailed(c.source, failure);
              if (e.visible !== null) {
                unconfirmed = true;
                damaged.delete(e.visible);
                results.push({ ...base, outcome: 'failed', reason: CATALOG_SYNC_UNCONFIRMED });
              } else if (failure.code === 'character_changed') {
                results.push({ ...base, outcome: 'failed', reason: STALE_PACKAGE_CHECK });
              } else results.push({ ...base, outcome: 'failed', reason: failure.code, ...detailField(failure) });
            }
          }
        }
      }
      if (!finished && (installed > 0 || unconfirmed)) await finish();
    } finally {
      hold?.release();
    }
    return { ok: true, results };
  }

  return {
    'character.list': async () => {
      const catalog = ctx.library?.catalog;
      if (!catalog) throw new BridgeFailure('failed', '没有配置角色目录');
      const current = await currentCharacter(ctx);
      try {
        const doc = readCatalogDocument(catalog);
        const sizeKey = (entry: CatalogEntry) =>
          (entry.definitionRef === undefined ? null : JSON.stringify([catalog, entry.definition, entry.definitionRef.sha256]));
        const published = new Set(doc.entries.map(sizeKey));
        for (const key of packageSizes.keys()) if (!published.has(key)) packageSizes.delete(key);
        // Without the scan, a row that cannot be read is listed as the scan would list it.
        let scanFailed = false;
        damaged = doc.entries.length === 0 ? new Map() : await scanDamage(catalog).catch((e: unknown) => {
          ctx.log(`character damage scan failed: ${e instanceof Error ? e.message : String(e)}`);
          scanFailed = true;
          return new Map<string, Damage>();
        });
        const damagedEntry = (entry: CatalogEntry) => {
          let listed = characterEntry({ id: entry.id }, entry.id, false);
          try {
            listed = characterEntry(readCatalogEntry(doc.root, entry, { strictSymlinks: true }).json, entry.id, false);
          } catch { /* the unrecoverable label is still named by the catalog ID */ }
          return { ...listed, damaged: true };
        };
        const realRoot = realpathSync(dirname(catalog));
        return await Promise.all(doc.entries.map(async (entry) => {
          if (damaged.get(entry.id)?.definition === entry.definition) return damagedEntry(entry);
          let read: ReturnType<typeof readCatalogEntry>;
          try {
            read = readCatalogEntry(doc.root, entry, { onEscape: () => new Error('missing_or_escaping_file') });
          } catch (e) {
            if (scanFailed) return damagedEntry(entry);
            throw e;
          }
          const { pkgDir: defDir, json: parsed } = read;
          const active = entry.id === current;
          let pkgDir: string | null = null;
          try {
            pkgDir = dirname(containedPackagePath(realRoot, entry.definition));
          } catch { /* symlink or escaping path: no art served */ }
          // A missing head, portrait or background is left out.
          const art = pkgDir === null ? {}
            : Object.fromEntries((['head', 'portrait', 'background'] as const).filter((kind) => resolveArtFile(pkgDir, parsed, kind) !== null)
              .map((kind) => [kind, `${SCHEME}://${HOST}/characters/${entry.id}/${kind}.png`]));
          // character_library.py `view()`'s version: the package's character.json `version`.
          const { version } = parsed as { version?: unknown };
          let stage = false;
          try {
            stage = pkgDir !== null && hasStage(pkgDir, parsed, entry.id);
          } catch { /* an unreadable bundle or presentation document: no showcase */ }
          const listed = { ...characterEntry(parsed, entry.id, active), version: typeof version === 'string' ? version : '', stage, ...art,
            ...(pkgDir !== null && { bytes: await packageBytes(pkgDir, sizeKey(entry)) }) };
          return active ? { ...listed, ...looksOf(ctx, entry.id, defDir) } : listed;
        }));
      } catch (e) {
        throw new BridgeFailure('failed', e instanceof Error ? e.message : String(e));
      }
    },
    /** A package or a folder with character.json, installed with character_tool; agentd started on an empty library has no
     *  mouth, persona or state to switch, so it starts again on the new one. */
    'character.switchTo': async ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'character id');
      if (damaged.has(id)) return { ok: false, stage: 'prepare', reason: 'invalid_package' };
      const recovery = await ctx.library?.recoverRole?.(id);
      if (recovery != null) return recovery;
      if (!ctx.switcher) throw new BridgeFailure('unavailable', NOT_LINKED);
      const outcome = await ctx.switcher.switchOutcome(id);
      switch (outcome.kind) {
        case 'switched': return { ok: true };
        case 'failed': return { ok: false, stage: outcome.stage, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
        case 'superseded': return { ok: false, stage: 'prepare', reason: 'superseded' };
        case 'noAvatar': throw new BridgeFailure('unavailable', NOT_LINKED);
      }
    },
    /** No argument: one picked package, refused when its id is installed. `{step: 'check', folder}`: the packages picked (files,
     *  folders or both; on Windows the one `folder` says), each with its relation to the installed one, and the install's token.
     *  `{step: 'install', token, items: [{index, replace}]}`: each listed candidate in turn, the installed one replaced where
     *  `replace`; one roster refresh and at most one restart for the batch. */
    'character.importPackage': async ([request]) => {
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: '没有配置角色目录' };
      // The install's failure.
      const missing = missingComponent(ctx);
      if (missing !== null) return { ok: false, reason: `角色包导入失败：${missing}` };
      if (request !== undefined && request !== null) {
        if (isObject(request) && request.step === 'check' && typeof request.folder === 'boolean') {
          return checkPackages(dirname(catalog), request.folder);
        }
        const token = isObject(request) && request.step === 'install' ? request.token : undefined;
        const items = typeof token === 'string' ? packagePlan((request as Record<string, unknown>).items) : null;
        if (typeof token !== 'string' || items === null) throw new BridgeFailure('bad_args', 'character.importPackage');
        return installPackages(catalog, token, items);
      }
      const picked = await ctx.dialog.pickPackage();
      if (picked === null) return { ok: false, reason: 'cancelled' };
      // Windows's file panel cannot pick a folder: a package's character.json stands for it.
      const source = basename(picked) === 'character.json' ? dirname(picked) : picked;
      const sw = ctx.switcher;
      const hold = sw?.hold();
      if (sw && !hold) return { ok: false, reason: '角色正在切换，或另一个导入还没完成' };
      try {
        await imports(ctx).tracker.run('package', source.endsWith('.endfield-character') ? basename(source, '.endfield-character') : basename(source),
          async (progress) => {
            const before = catalogEntries(catalog);
            const reply = await ctx.library!.runTool('character_tool.py',
              ['install', source, '--library', dirname(catalog), '--validate-with', ctx.library!.validationHost()], progress);
            if (reply.status !== 0) throw new ToolError(reply.stderr, await pickedPublication(catalog, source, reply, before));
          },
          async () => {
            ctx.library!.rosterChanged();
            // A renderer stopped for want of a character starts on the new roster.
            if (await currentCharacter(ctx) === null && ctx.supervisor) {
              ctx.log('first character imported: restarting children');
              ctx.supervisor.restart();
              ctx.supervisor.restartAvatar?.();
            }
          });
      } catch (e) {
        if (!(e instanceof ToolError)) return { ok: false, reason: `角色包导入失败：${e instanceof Error ? e.message : String(e)}` };
        const failure = packageToolFailure(e.stderr);
        importFailed(source, failure);
        if (e.visible !== null) {
          damaged.delete(e.visible);
          ctx.library!.rosterChanged();
          ctx.preview?.packagesChanged();
          return { ok: false, reason: CATALOG_SYNC_UNCONFIRMED };
        }
        return { ok: false, reason: failure.code, ...detailField(failure) };
      } finally {
        hold?.release();
      }
      return { ok: true };
    },
    /** Uninstalls `id`'s package; with `forget` agentd also deletes her memory facts and state, else they stay. The current
     *  character is first switched to the default, or to the first other one when she is the default; with the last one gone
     *  agentd and the renderer start again on the empty library. A damaged package needs separate confirmation and never forgets. */
    'character.removePackage': async ([of, forget]) => {
      const removingDamage = isObject(of) && of.damaged === true;
      if (isObject(of) && forget === undefined) {
        if (!removingDamage && of.recover === true) return recoverUninstallCleanups();
        const id = characterArg(of.id), intent = of.intent;
        if (!removingDamage && id !== null && typeof intent === 'string' && CLEANUP_INTENT.test(intent)) {
          return { ok: true, cleanup: await forgetCharacter(id, intent) };
        }
      }
      const id = characterArg(removingDamage ? of.id : of);
      if (id === null || (forget !== undefined && (removingDamage || typeof forget !== 'boolean')) ||
          (removingDamage && Object.keys(of).some((key) => key !== 'id' && key !== 'damaged'))) {
        throw new BridgeFailure('bad_args', 'character.removePackage');
      }
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: '没有配置角色目录' };
      const intent = forget === true ? randomUUID() : null;
      const runtime = ctx.agentd?.runtimePath;
      if (intent !== null && !runtime) return { ok: false, reason: '后台数据目录未配置' };
      const sw = ctx.switcher;
      if (sw && (sw.busy || sw.held)) return { ok: false, reason: '角色正在切换，或另一个导入还没完成' };
      try {
        ctx.mmdSync?.sync.checkIdle();
      } catch (e) {
        if (e instanceof MotionFailureError) return { ok: false, ...e.failure };
        throw e;
      }
      const hold = sw?.hold();
      if (sw && !hold) return { ok: false, reason: '角色正在切换，或另一个导入还没完成' };
      let cleanup: Awaited<ReturnType<typeof forgetCharacter>> | undefined;
      try {
        const doc = readCatalogDocument(catalog);
        const selectedDamage = damaged.get(id);
        const knownDamage = selectedDamage !== undefined && doc.entries.some((entry) => entry.id === id && entry.definition === selectedDamage.definition);
        if (removingDamage !== knownDamage) return { ok: false, reason: 'invalid_package', detail: '请重新读取角色目录后再卸载' };
        const others = doc.entries.map((e) => e.id).filter((x) => x !== id);
        let current = others.length > 0 ? await currentCharacter(ctx) : null;
        if (!removingDamage && current === id) {
          if (!hold) return { ok: false, reason: NOT_LINKED };
          const target = doc.defaultCharacter !== null && others.includes(doc.defaultCharacter) ? doc.defaultCharacter : others[0]!;
          const outcome = await hold.switchOutcome(target);
          if (outcome.kind === 'failed') return { ok: false, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
          if (outcome.kind !== 'switched') return { ok: false, reason: outcome.kind === 'noAvatar' ? NOT_LINKED : CHANGED };
          current = target;
        }
        const args = ['remove', id, '--library', dirname(catalog)];
        if (removingDamage) {
          const selected = (await scanDamage(catalog)).get(id);
          if (selected === undefined || selected.selection !== selectedDamage?.selection) {
            return { ok: false, reason: 'invalid_package', detail: '请重新读取角色目录后再卸载' };
          }
          if (!await ctx.confirm(`移除损坏的角色包 ${id}？\n只移除这个角色包，保留记忆、状态和会话。也可取消后重新导入。`)) {
            return { ok: false, reason: 'cancelled' };
          }
          args.push('--damaged-selection', selected.selection);
        }
        if (intent !== null) args.push('--cleanup', dirname(runtime!), intent);
        const reply = await ctx.library!.runTool('character_tool.py', args);
        if (reply.status !== 0) {
          if (publishedDespiteError(catalog, reply, doc.entries, id, null)) {
            damaged.delete(id);
            ctx.library!.rosterChanged();
            ctx.preview?.packagesChanged();
            ctx.log(`character removal ${id}: ${CATALOG_SYNC_UNCONFIRMED}`);
            return { ok: false, reason: CATALOG_SYNC_UNCONFIRMED };
          }
          const failure = packageToolFailure(reply.stderr);
          return { ok: false, reason: failure.code, ...detailField(failure) };
        }
        let ids: unknown;
        try { ids = resultLine(reply.last).ids; } catch { /* Validate the result below. */ }
        if (!Array.isArray(ids) || ids.some((entry) => characterArg(entry) === null || entry === id)) {
          // The removal is committed: the roster is read again before the failure is reported.
          damaged.delete(id);
          ctx.library!.rosterChanged();
          ctx.preview?.packagesChanged();
          ctx.log(`character removal ${id}: no valid roster in the tool's reply`);
          return { ok: false, reason: 'internal_error', detail: '角色工具未返回有效的卸载名册' };
        }
        const emptied = ids.length === 0;
        damaged.delete(id);
        ctx.library!.rosterChanged();
        ctx.preview?.packagesChanged();
        const shellCurrent = sw?.current ?? null;
        const shellCurrentMissing = shellCurrent !== null && !ids.includes(shellCurrent);
        // The last role normally needs no state read. An external install can leave a replacement in the committed roster.
        if (!emptied && others.length === 0 && !shellCurrentMissing) current = await currentCharacter(ctx);
        const currentMissing = shellCurrentMissing || (current !== null && !ids.includes(current));
        // Before the restart below, which takes agentd away.
        if (intent !== null) cleanup = await forgetCharacter(id, intent);
        if ((emptied || currentMissing) && ctx.supervisor) {
          ctx.log(emptied ? 'last character removed: restarting children'
            : removingDamage && current === id ? 'current damaged character removed: restarting children'
            : 'current character no longer installed: restarting children');
          sw?.emptied?.();
          ctx.supervisor.restart();
          ctx.supervisor.restartAvatar?.();
        } else if (removingDamage && ctx.supervisor) {
          if (ctx.supervisor.state().kind !== 'running') ctx.supervisor.restart();
          if (ctx.supervisor.avatar().kind !== 'running') ctx.supervisor.restartAvatar?.();
        }
      } finally {
        hold?.release();
      }
      return { ok: true, ...(cleanup && { cleanup }), ...(cleanup && cleanup.stage !== 'complete' && { forgetFailed: cleanup.detail ?? cleanup.stage }) };
    },
    /** Writes `id`'s package as a `.endfield-character` where the user chooses, without the appearances imported on this
     *  machine (`stripped` counts them); an existing file there is replaced only once the export has succeeded. */
    'character.exportPackage': async ([of]) => {
      const id = characterArg(of);
      if (id === null) throw new BridgeFailure('bad_args', 'character.exportPackage');
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: '没有配置角色目录' };
      const missing = missingComponent(ctx);
      if (missing !== null) return { ok: false, reason: `角色包导出失败：${missing}` };
      const found = loadCatalogCharacter(catalog, id, { strictSymlinks: true });
      if (found === null) return { ok: false, reason: 'unknown_character', detail: id };
      const version = typeof found.json.version === 'string' ? found.json.version : '';
      const chosen = await picker.saveAs({ title: '导出角色包', name: `${id}-${version}.endfield-character` });
      if (chosen === null) return { ok: false, reason: 'cancelled' };
      const file = chosen.endsWith('.endfield-character') ? chosen : `${chosen}.endfield-character`;
      const sw = ctx.switcher;
      // An install over her package while the export reads it would delete files under it.
      if (sw && (sw.busy || sw.held)) return { ok: false, reason: '角色正在切换，或另一个导入还没完成' };
      // character_tool refuses an existing output, and a failed export must not cost the file already there.
      const partial = join(dirname(file), `.${randomUUID()}.endfield-character`);
      if (sw) sw.held = true;
      try {
        const reply = await ctx.library!.runTool('character_tool.py', ['export', found.pkgDir, '--output', partial]);
        if (reply.status !== 0) {
          const failure = packageToolFailure(reply.stderr);
          return { ok: false, reason: failure.code, ...detailField(failure) };
        }
        renameSync(partial, file);
        const { stripped_appearances: stripped } = JSON.parse(reply.last) as { stripped_appearances?: unknown };
        return { ok: true, file, stripped: Array.isArray(stripped) ? stripped.length : 0 };
      } finally {
        if (sw) sw.held = false;
        try {
          rmSync(partial, { force: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
          ctx.log(`character export temporary package cleanup failed: ${code}`);
        }
      }
    },
    'character.importMotion': () => importMotion(ctx, picker, 'motion', MOTION_EXTENSIONS,
      '选择 VMD、BVH、glTF/GLB、VRMA 或 FBX 动作文件，或包含 VMD 的 ZIP 压缩包；支持多选', NO_LIBRARY),
    'character.importOutfit': () => onOutfit(ctx, null, async (library, character, link) => {
      const missing = missingComponent(ctx);
      if (missing !== null) throw new BridgeFailure('internal', missing);
      const source = await picker.folder({ title: '导入外观模组', message: '选择包含 mod.ini 的外观目录（仅导入至本机）' });
      if (source === null) throw new BridgeFailure('cancelled', 'character.importOutfit');
      const outfit = await imports(ctx).tracker.run('outfit', basename(source), async (progress) => {
        const host = validationHost(ctx, (detail) => new BridgeFailure('validate_failed', detail));
        const { last, status, stderr } = await ctx.library!.runTool('outfit_tool.py', outfitImportArgs(library, character, source, host),
          progress);
        if (status !== 0) throw outfitFailure(stderr, basename(source));
        return importedOutfit(last);
      }, () => reloadAvatar(ctx, link));
      return { ok: true, appearance: { id: outfit.id, name: outfit.name }, warnings: outfit.warnings };
    }),
    'character.removeOutfit': ([of, id]) => {
      // C3 appearance ids are 1–64 bytes, as action ids are.
      const expected = characterArg(of), appearance = motionID(id);
      if (expected === null || appearance === null) throw new BridgeFailure('bad_args', 'character.removeOutfit');
      return onOutfit(ctx, expected, async (library, character, link) => {
        const host = validationHost(ctx, (detail) => new BridgeFailure('validate_failed', detail));
        const { status, stderr } = await ctx.library!.runTool('outfit_tool.py', outfitRemoveArgs(library, character, appearance, host));
        if (status !== 0) throw outfitFailure(stderr, null);
        // C3: the first appearance of her list is her default.
        const supportDir = ctx.config.supportDir, original = link.appearances[0]?.id;
        if (supportDir !== null && original !== undefined && lastAppearance(supportDir, character) === appearance) {
          saveLastAppearance(supportDir, character, original);
        }
        await reloadAvatar(ctx, link);
        return { ok: true, appearance: { id: appearance } };
      });
    },
    'character.listImportedMotions': ([of]) => {
      const expected = characterArg(of);
      if (expected === null) throw new BridgeFailure('bad_args', 'character.listImportedMotions');
      return onCurrent(expected, false, async (library, character) => ({
        motions: importedMotions(await tool(['list', '--library', library, '--character', character])),
      }));
    },
    'character.renameMotion': ([of, id, title]) => {
      const expected = characterArg(of), action = motionID(id), name = motionTitle(title);
      if (expected === null || action === null || name === null) throw new BridgeFailure('bad_args', 'character.renameMotion');
      return onCurrent(expected, true, async (library, character) => {
        ctx.mmdSync?.sync.checkIdle();
        const line = await tool(['rename', '--library', library, '--character', character, `--action=${action}`, `--title=${name}`,
          '--validate-with', host()]);
        if (typeof line.title !== 'string') throw new MotionFailureError({ reason: 'internal', detail: `motion_tool printed no result: ${JSON.stringify(line)}` });
        if (ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
        return { id: action, title: line.title };
      });
    },
    'character.removeMotion': ([of, id]) => {
      const expected = characterArg(of), action = motionID(id);
      if (expected === null || action === null) throw new BridgeFailure('bad_args', 'character.removeMotion');
      return onCurrent(expected, true, async (library, character) => {
        ctx.mmdSync?.sync.checkIdle();
        await tool(['remove', '--library', library, '--character', character, `--action=${action}`, '--validate-with', host()]);
        // So the stored switch table does not keep ids past C3's 128-entry cap.
        const config = readObject(ctx.config.path);
        const all = config.action_switches;
        const table = typeof all === 'object' && all !== null ? (all as Record<string, unknown>)[character] : undefined;
        if (typeof table === 'object' && table !== null && action in table) {
          delete (table as Record<string, unknown>)[action];
          writeObject(ctx.config.path, config);
        }
        if (ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
        return { id: action };
      });
    },
    'character.importState': () => imports(ctx).tracker.state,
    'character.onImport': watch('character.onImport', imports(ctx).events),
    'character.getPlaylist': async ([of]) => {
      const expected = characterArg(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      const character = await playlistCharacter(expected);
      const list = decodePlaylists(readObject(ctx.config.path).motion_playlists)[character] ?? { items: [], loop: 'off', speed: 1 };
      return { items: list.items, loop: list.loop, speed: list.speed };
    },
    'character.setPlaylist': async ([of, value]) => {
      const expected = characterArg(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      const list = playlistArg(value);
      const character = await playlistCharacter(expected);
      const config = readObject(ctx.config.path);
      const table = decodePlaylists(config.motion_playlists);
      table[character] = list;
      config.motion_playlists = table;
      writeObject(ctx.config.path, config);
      return { ok: true };
    },
    'character.expressions': async () => {
      const catalog = ctx.library?.catalog;
      if (!catalog) throw new BridgeFailure('failed', NO_LIBRARY);
      const character = await currentCharacter(ctx);
      if (character === null) throw new BridgeFailure('failed', NOT_LINKED);
      try {
        return packageExpressions(catalog, character);
      } catch (e) {
        throw new BridgeFailure('failed', `读取表情失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    'motion.tryGenerate': async ([prompt]) => {
      if (typeof prompt !== 'string') throw new BridgeFailure('invalid_args', 'prompt: a string');
      if ([...prompt].length > PROMPT_MAX) return { ok: false, reason: 'invalid' };
      if (!ctx.agentd) return { ok: false, reason: 'offline' };
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await ctx.agentd.json('POST', '/motions/try', { prompt });
      } catch (e) {
        return { ok: false, reason: e instanceof NotSentError ? 'offline' : e instanceof Error ? e.message : String(e) };
      }
      const { status, body } = reply;
      const motion = body?.motion;
      if (status === 200 && isObject(motion) && typeof motion.id === 'string' && typeof motion.length_s === 'number') {
        return { ok: true, id: motion.id, seconds: motion.length_s };
      }
      if (status === 409 && body?.error === 'no_service') return { ok: false, reason: 'no_service' };
      if (status === 400) return { ok: false, reason: 'invalid' };
      return { ok: false, reason: typeof body?.error === 'string' ? body.error : `HTTP ${status}` };
    },
    /** One picked `.endfield-voice` pack, uploaded through agentd to the voice service and bound to `character`. */
    'voice.importPack': async ([request]) => {
      const character = isObject(request) ? characterArg(request.character) : null;
      if (character === null) throw new BridgeFailure('bad_args', 'voice.importPack');
      const agentd = ctx.agentd;
      if (!agentd) return { ok: false, reason: 'offline' };
      const [path] = await picker.files({ title: '导入声线包', message: '选择 .endfield-voice 声线包', extensions: ['endfield-voice'], multiple: false });
      if (path === undefined) return { ok: false, reason: 'cancelled' };
      try {
        const pack = await imports(ctx).tracker.run('voice', basename(path, '.endfield-voice'),
          (progress) => uploadVoicePack(agentd, path, character, progress), async () => {});
        return { ok: true, ...pack };
      } catch (e) {
        if (e instanceof VoicePackFailure) return { ok: false, reason: e.reason, ...detailField(e) };
        if (e instanceof NotSentError) return { ok: false, reason: 'offline' };
        return { ok: false, reason: 'internal_error', detail: e instanceof Error ? e.message : String(e) };
      }
    },
    'mocap.captureVideo': async ([opts], page) => {
      if (!isObject(opts) || (opts.handle === undefined && opts.url === undefined) || (opts.handle !== undefined && opts.url !== undefined)) {
        throw new BridgeFailure('invalid_args', '{handle | url, engine?, includeHands?, includeFace?, animeStyle?, maxSeconds?}');
      }
      const payload: Record<string, unknown> = {};
      if (opts.handle !== undefined) {
        if (typeof opts.handle !== 'string') throw new BridgeFailure('invalid_args', 'handle: string');
        const picked = page.picked.get(opts.handle);
        if (!picked || picked.purpose !== 'mocap_video') {
          return { ok: false, reason: 'invalid_handle' };
        }
        payload.video_path = picked.path;
      } else {
        if (typeof opts.url !== 'string') throw new BridgeFailure('invalid_args', 'url: string');
        const trimmed = opts.url.trim();
        if (!/^https?:\/\/\S+$/i.test(trimmed) || trimmed.length > 2048) {
          return { ok: false, reason: 'invalid_url' };
        }
        payload.video_url = trimmed;
      }
      if (opts.engine !== undefined && !['auto', 'instant', 'gemx_fah'].includes(String(opts.engine))) {
        throw new BridgeFailure('invalid_args', 'engine: auto | instant | gemx_fah');
      }
      for (const flag of ['includeHands', 'includeFace', 'animeStyle'] as const) {
        if (opts[flag] !== undefined && typeof opts[flag] !== 'boolean') {
          throw new BridgeFailure('invalid_args', `${flag}: boolean`);
        }
      }
      if (opts.maxSeconds !== undefined && (typeof opts.maxSeconds !== 'number' || !Number.isFinite(opts.maxSeconds) || opts.maxSeconds < 0.5 || opts.maxSeconds > 30)) {
        throw new BridgeFailure('invalid_args', 'maxSeconds: 0.5..30');
      }
      if (!ctx.agentd) return { ok: false, reason: 'offline' };
      if (opts.engine !== undefined) payload.engine = opts.engine;
      if (opts.includeHands !== undefined) payload.include_hands = opts.includeHands;
      if (opts.includeFace !== undefined) payload.include_face = opts.includeFace;
      if (opts.animeStyle !== undefined) payload.anime_style = opts.animeStyle;
      if (opts.maxSeconds !== undefined) payload.max_seconds = opts.maxSeconds;
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await ctx.agentd.json('POST', '/mocap/capture', payload);
      } catch (e) {
        return { ok: false, reason: e instanceof NotSentError ? 'offline' : e instanceof Error ? e.message : String(e) };
      }
      const { status, body } = reply;
      const clip = body?.clip;
      if (status === 200 && isObject(clip) && typeof clip.id === 'string' && typeof clip.length_s === 'number') {
        return {
          ok: true,
          id: clip.id,
          seconds: clip.length_s,
          frames: typeof clip.frames === 'number' ? clip.frames : 0,
          engine: typeof clip.engine === 'string' ? clip.engine : 'auto',
          hasHands: clip.has_hands === true,
          hasFace: clip.has_face === true,
          faceFrames: typeof clip.face_frames === 'number' ? clip.face_frames : 0,
          quality: isObject(clip.quality) ? clip.quality : {},
          timingMs: isObject(clip.timing_ms) ? clip.timing_ms : {},
        };
      }
      if (status === 409 && body?.error === 'plugin_off') return { ok: false, reason: 'plugin_off' };
      if (status === 409 && body?.error === 'no_service') return { ok: false, reason: 'no_service' };
      return { ok: false, reason: typeof body?.error === 'string' ? body.error : `HTTP ${status}` };
    },
    'mocap.listSources': async () => {
      if (!ctx.mocapLive) throw new BridgeFailure('not_implemented', 'mocap.listSources');
      return ctx.mocapLive.listSources();
    },
    'mocap.pushFrame': async ([opts]) => {
      if (!isObject(opts) || typeof opts.imageBase64 !== 'string' || !opts.imageBase64 || opts.imageBase64.length > 3_000_000) {
        throw new BridgeFailure('invalid_args', '{imageBase64: string, streamId?, dt?, includeHands?, includeFace?, animeStyle?}');
      }
      const streamId = opts.streamId === undefined ? 'live-1' : String(opts.streamId);
      if (opts.streamId !== undefined && (typeof opts.streamId !== 'string' || !streamId || streamId.length > 64)) {
        throw new BridgeFailure('invalid_args', 'streamId: non-empty string (<= 64)');
      }
      if (opts.dt !== undefined && (typeof opts.dt !== 'number' || !Number.isFinite(opts.dt) || opts.dt < 0.005 || opts.dt > 0.5)) {
        throw new BridgeFailure('invalid_args', 'dt: 0.005..0.5');
      }
      for (const flag of ['includeHands', 'includeFace', 'animeStyle'] as const) {
        if (opts[flag] !== undefined && typeof opts[flag] !== 'boolean') {
          throw new BridgeFailure('invalid_args', `${flag}: boolean`);
        }
      }
      if (!ctx.agentd) return { ok: false, streamId, reason: 'offline' };
      const payload: Record<string, unknown> = { jpeg_b64: opts.imageBase64, stream_id: streamId };
      if (opts.dt !== undefined) payload.dt = opts.dt;
      if (opts.includeHands !== undefined) payload.include_hands = opts.includeHands;
      if (opts.includeFace !== undefined) payload.include_face = opts.includeFace;
      if (opts.animeStyle !== undefined) payload.anime_style = opts.animeStyle;
      ctx.mocapLive?.setActive(true);
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await ctx.agentd.json('POST', '/mocap/live/frame', payload);
      } catch (e) {
        return { ok: false, streamId, reason: e instanceof NotSentError ? 'offline' : e instanceof Error ? e.message : String(e) };
      }
      const { status, body } = reply;
      if (status === 200 && body) {
        const pose = isObject(body.pose) ? (body.pose as unknown as LivePosePayload) : null;
        const delivered = pose ? (ctx.mocapLive?.sendLivePose(pose) ?? false) : false;
        const faceCount = pose && Array.isArray(pose.face) ? pose.face.length : 0;
        return {
          ok: true,
          streamId,
          detected: body.detected_person === true || body.detected === true,
          detectedFace: body.detected_face === true,
          hasHands: opts.includeHands !== false,
          hasFace: opts.includeFace !== false && body.detected_face === true,
          faceControls: faceCount,
          delivered,
          timingMs: isObject(body.timing_ms) ? body.timing_ms : {},
        };
      }
      if (status === 409 && body?.error === 'plugin_off') {
        ctx.mocapLive?.setActive(false);
        return { ok: false, streamId, reason: 'plugin_off' };
      }
      if (status === 409 && body?.error === 'no_service') {
        ctx.mocapLive?.setActive(false);
        return { ok: false, streamId, reason: 'no_service' };
      }
      return { ok: false, streamId, reason: typeof body?.error === 'string' ? body.error : `HTTP ${status}` };
    },
    'mocap.stopLive': async (args) => {
      const opts = args[0];
      if (opts !== undefined && !isObject(opts)) {
        throw new BridgeFailure('invalid_args', '{streamId?}');
      }
      const streamId = opts?.streamId === undefined ? 'live-1' : String(opts.streamId);
      if (opts?.streamId !== undefined && (typeof opts.streamId !== 'string' || !streamId || streamId.length > 64)) {
        throw new BridgeFailure('invalid_args', 'streamId: non-empty string (<= 64)');
      }
      ctx.mocapLive?.sendLivePose({ active: false });
      ctx.mocapLive?.setActive(false);
      if (ctx.agentd) {
        try {
          await ctx.agentd.json('POST', '/mocap/live/stop', { stream_id: streamId });
        } catch {
          // Best-effort cleanup when agentd is offline or restarting.
        }
      }
      return { ok: true, streamId };
    },
  };
}

const SCAN_GONE: MotionFailure = { reason: 'scan_gone', detail: '识别结果已失效，请重新导入' };

/** motion_tool `mmd-detail`'s detail as `mmd.detail` sends it (web `MmdDetail`); `internal` when its shape is not that. */
function mmdDetail(line: Record<string, unknown>): Record<string, unknown> {
  const bad = () => new MotionFailureError({ reason: 'internal', detail: `motion_tool printed no detail: ${JSON.stringify(line)}` });
  const object = (v: unknown): Record<string, unknown> => {
    if (isObject(v)) return v;
    throw bad();
  };
  const of = <T>(is: (v: unknown) => v is T) => (v: unknown): T => {
    if (is(v)) return v;
    throw bad();
  };
  const text = of((v): v is string => typeof v === 'string'), flag = of((v): v is boolean => typeof v === 'boolean');
  const number = of((v): v is number => typeof v === 'number');
  const list = <T>(item: (v: unknown) => T) => (v: unknown): T[] => {
    if (Array.isArray(v)) return v.map(item);
    throw bad();
  };
  const orNull = <T>(v: unknown, read: (v: unknown) => T): T | null => (v === null ? null : read(v));
  const d = object(line.detail), lanes = object(d.lanes);
  return {
    id: text(d.id), source: orNull(d.source, text),
    face: orNull(d.face, (v) => {
      const f = object(v);
      return { mapped: list(text)(f.mapped), unmapped: list(text)(f.unmapped), blinkFromDance: flag(f.blink_from_dance) };
    }),
    camera: orNull(d.camera, (v) => {
      const c = object(v), fov = list(number)(c.fov_deg);
      if (fov.length !== 2) throw bad();
      return { cuts: list(number)(c.cuts), fovDeg: fov };
    }),
    bgm: orNull(d.bgm, (v) => {
      const b = object(v);
      return { name: text(b.name), offsetS: orNull(b.offset_s, number) };
    }),
    lanes: { bins: number(lanes.bins), mouth: orNull(lanes.mouth, list(number)), loudness: orNull(lanes.loudness, list(number)) },
  };
}

/** Where the app instance of `supportDir` unpacks its MMD scans: instances of other support dirs run beside it. */
export function mmdScanRoot(supportDir: string): string {
  return join(tmpdir(), 'agentic-complex-mmd-scan', createHash('sha256').update(supportDir).digest('hex').slice(0, 16));
}

/** Deletes every scan under `scanRoot`: at start-up none is waiting for its import, at quit none will be imported. */
export function dropMmdScans(scanRoot: string): void {
  rmSync(scanRoot, { recursive: true, force: true });
}

/** `mmd.scan` unpacks into a fresh folder under `scanRoot`; the one scan waiting for its import keeps its folder until a new
 *  scan, its import or `mmd.dropScan`. Without a support dir there is no library to scan for. */
export function mmdOps(ctx: OpsContext, picker: ImportPicker = electronPicker, scanRoot = mmdScanRoot(ctx.config.supportDir ?? '')): Ops {
  let pending: { token: string; dir: string; scan: MmdScan } | null = null;
  const drop = () => {
    if (pending !== null) rmSync(pending.dir, { recursive: true, force: true });
    pending = null;
  };

  /** `body` on the current character while the switch is held, the sync idle and her components there. */
  async function onMmd<T>(body: (link: NonNullable<OpsContext['avatar']>, library: string, character: string) => Promise<T>): Promise<T> {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY });
    if (!link || !sw) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK });
    ctx.mmdSync?.sync.checkIdle();
    return await holdingMotions(link, sw, async (character) => {
      ctx.mmdSync?.sync.checkIdle();
      const missing = missingComponent(ctx);
      if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
      return body(link, dirname(catalog), character);
    });
  }

  return {
    'mmd.list': async () => {
      try {
        const library = libraryDir(ctx);
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', ['mmd-list', '--library', library]);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return motionReply({ entries: mmdEntries(resultLine(last)) }, true);
      } catch (e) {
        return motionReply(e instanceof MotionFailureError ? e.failure
          : { reason: 'internal', detail: e instanceof Error ? e.message : String(e) }, false);
      }
    },
    /** Read-only: no switch hold, so it answers while another import runs. */
    'mmd.detail': async ([value]) => {
      const id = motionID(value);
      if (id === null) throw new BridgeFailure('bad_args', 'mmd.detail');
      try {
        const library = libraryDir(ctx);
        const character = await currentCharacter(ctx);
        if (character === null) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK });
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
          ['mmd-detail', '--library', library, '--character', character, `--action=${id}`]);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return motionReply({ detail: mmdDetail(resultLine(last)) }, true);
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
    },
    'mmd.scan': async ([options]) => {
      if (typeof options !== 'object' || options === null || typeof (options as { folder?: unknown }).folder !== 'boolean') {
        throw new BridgeFailure('bad_args', 'mmd.scan');
      }
      try {
        const library = ctx.library;
        if (!library) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY });
        const missing = missingComponent(ctx);
        if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
        drop();
        const paths = await picker.filesOrFolder({ title: '导入 MMD 舞蹈', message: '选择 MMD 工程文件夹、ZIP 压缩包，或 VMD 与音频文件；支持多选',
          extensions: MMD_SCAN_EXTENSIONS, folder: (options as { folder: boolean }).folder });
        if (paths.length === 0) return { ok: false, reason: 'cancelled' };
        const token = randomUUID(), dir = join(scanRoot, token);
        mkdirSync(scanRoot, { recursive: true });
        try {
          const { last, status, stderr } = await library.runTool('motion_tool.py', mmdScanArgs(paths, dir));
          if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
          const scan = scannedMmd(last);
          drop();
          pending = { token, dir, scan };
          return { ok: true, token, scan };
        } catch (e) {
          rmSync(dir, { recursive: true, force: true });
          throw e;
        }
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
    },
    'mmd.dropScan': ([token]) => {
      if (pending?.token === token) drop();
      return undefined;
    },
    /** Adds music picked anywhere to the pending scan's audio; `audio` is its index there. */
    'mmd.pickScanAudio': async ([token]) => {
      if (typeof token !== 'string') throw new BridgeFailure('bad_args', 'mmd.pickScanAudio');
      if (pending === null || pending.token !== token) return motionReply(SCAN_GONE, false);
      const [path] = await picker.files({ title: '选择配套音频', message: '选择与该舞蹈同步播放的音频文件', extensions: BGM_EXTENSIONS, multiple: false });
      if (path === undefined) return { ok: false, reason: 'cancelled' };
      // The scan may have been replaced or dropped while the panel was open.
      if (pending === null || pending.token !== token) return motionReply(SCAN_GONE, false);
      const scan = pending.scan;
      let audio = scan.audio.findIndex((a) => a.path === path);
      if (audio < 0) audio = scan.audio.push({ path, name: basename(path) }) - 1;
      return { ok: true, scan, audio };
    },
    /** Each item in turn; the first failure stops the rest and comes back with the actions already imported. */
    'mmd.importScan': async ([value]) => {
      const done: unknown[] = [];
      const failed = (e: unknown) => ({ ...motionReply(motionFailure(e), false), actions: done });
      let scan: MmdScan;
      try {
        ctx.mmdSync?.sync.checkIdle();
        const token = typeof value === 'object' && value !== null ? (value as { token?: unknown }).token : undefined;
        if (pending === null || token !== pending.token) throw new MotionFailureError(SCAN_GONE);
        scan = pending.scan;
      } catch (e) {
        return failed(e);
      }
      const plan = mmdPlanArg(value, scan);
      try {
        await onMmd(async (link, library, character) => {
          // From here the scan's folder is this import's; a new scan does not delete it.
          const taken = pending!;
          pending = null;
          try {
            for (const [i, item] of plan.items.entries()) {
              const body = scan.bodies[item.body]!;
              const path = <T extends { path: string }>(list: T[], index: number | null) => (index === null ? null : list[index]!.path);
              const reload = i === plan.items.length - 1 ? () => reloadAvatar(ctx, link) : async () => {};
              done.push(await imports(ctx).tracker.run('mmd', item.title, async (progress) => {
                const host = validationHost(ctx, (detail) => new MotionFailureError({ reason: 'validate_failed', detail }));
                const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', mmdImportArgs(library, character, {
                  source: body.path, morph: path(scan.faces, plan.face), camera: path(scan.cameras, plan.camera),
                  bgm: path(scan.audio, plan.audio), bgmStartS: plan.bgmStartS, title: item.title, project: plan.project, role: body.label,
                }, host), progress);
                if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
                return importedMotion(last);
              }, reload));
            }
          } catch (e) {
            // The ones already published restart her.
            if (done.length > 0) await reloadAvatar(ctx, link);
            throw e;
          } finally {
            rmSync(taken.dir, { recursive: true, force: true });
          }
        });
        return { ok: true, actions: done };
      } catch (e) {
        return failed(e);
      }
    },
    'mmd.setMedia': async ([id, media]) => {
      const action = motionID(id);
      const m = typeof media === 'object' && media !== null ? media as { bgm?: unknown; bgmStartS?: unknown } : {};
      if (action === null || (m.bgm !== 'pick' && m.bgm !== 'none')
        || !(m.bgmStartS === null || (typeof m.bgmStartS === 'number' && Number.isFinite(m.bgmStartS)))) {
        throw new BridgeFailure('bad_args', 'mmd.setMedia');
      }
      const bgmStartS = m.bgmStartS as number | null;
      try {
        return await onMmd(async (link, library, character) => {
          const bgm = m.bgm === 'pick'
            ? (await picker.files({ title: '选择配套音频', message: '选择与该舞蹈同步播放的音频文件', extensions: BGM_EXTENSIONS, multiple: false }))[0] ?? null
            : null;
          if (m.bgm === 'pick' && bgm === null) return { ok: false, reason: 'cancelled' };
          const changed = await imports(ctx).tracker.run('mmd', bgm === null ? '' : motionImportTitle(bgm), async (progress) => {
            const host = validationHost(ctx, (detail) => new MotionFailureError({ reason: 'validate_failed', detail }));
            const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
              mmdMediaArgs(library, character, action, bgm, bgmStartS, host), progress);
            if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
            return mediaChanged(last);
          }, () => reloadAvatar(ctx, link));
          return { ok: true, action: changed };
        });
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
    },
    'mmd.syncState': () => ctx.mmdSync?.sync.state ?? MMD_SYNC_IDLE,
    'mmd.onSync': watch('mmd.onSync', ctx.mmdSync?.events ?? silentSource),
  };
}
