// `character.*` and `mmd.*`: the roster with its art, switching, the imported motions, the playlist in
// config.json, the one import of any file, package import, motion, MMD and outfit import, the shared MMD library's list and its bake into the current
// character, her expressions; `motion.tryGenerate`; `voice.importPack`. The previews are not here.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, posix } from 'node:path';
import { type ImportKind, type ImportStage, MMD_SYNC_IDLE, type MmdScan, MOTION_EXTENSIONS, MOTION_PROMPT_MAX } from '../../../../../protocol/ui-bridge/motion.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, type Failure, MAX_DETAIL } from '../../common/c3.ts';
import { recordError } from '../log.ts';
import {
  type ArtKind, artReference, characterEntry, type CharacterGender, characterGender, decodePlaylist, importCounts, type ImportCounts, importedMotions, mmdEntries, type MotionFailure,
  MotionFailureError, motionID, motionReply, motionTitle, playlistArg, resultLine, toolFailure,
} from '../../common/character.ts';
import { firstMissingFrom } from '../../common/config.ts';
import { silentSource } from '../../common/feed.ts';
import { type ImportProgress, ImportTracker } from '../../common/import-state.ts';
import { isObject } from '../../common/json.ts';
import { MmdSync, mmdSyncArgs, mmdSyncResult } from '../../common/mmd-sync.ts';
import type { PageSession } from '../../common/page.ts';
import { DEFAULT_PLUGINS } from '../../common/plugins.ts';
import {
  BGM_EXTENSIONS, convertArgs, convertedModel, type HeldFile, heldPackage, IMPORT_EXTENSIONS, importedMotion, importedOutfit,
  inspectArgs, inspectedFile, MMD_SCAN_EXTENSIONS, mmdImportArgs, mmdMediaArgs,
  mmdPlanArg, mmdScanArgs, motionFiles, motionImportArgs, motionImportTitle, outfitFailure,
  outfitImportArgs, outfitRemoveArgs, scannedMmd,
} from '../../common/imports.ts';
import { PushSource } from '../../common/push.ts';
import { sleep } from '../../common/sleep.ts';
import type { CharacterHold } from '../../common/switch.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import { type AgentdClient, NotSentError } from '../agentd/client.ts';
import { saveLastAppearance } from '../placement/store.ts';
import { fileFilter, filesOrFolderProperties } from '../platform/index.ts';
import { lastAppearance } from '../renderer/looks.ts';
import { LiveFollow } from '../stream/follow.ts';
import { type CatalogEntry, loadCatalogCharacter, readCatalogDocument, readCatalogEntry, readEntryJson } from '../catalog.ts';
import type { CharacterPackage } from '../character-package.ts';
import type { Ops, OpsContext, ToolResult } from './context.ts';
import { watch } from './events.ts';
import { holdingMotions, reloadAvatar } from './holding.ts';
import { configStore } from '../config-store.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { CATALOG_CHANGED } from '../../../../../protocol/ui-bridge/shell.mts';

/** Between two pictures of the followed window for the page. */
const PREVIEW_MS = 100;
const NOT_LINKED = () => i18n.t('appMain:shared.notLinked');
const NO_LINK = () => i18n.t('appMain:shared.noLink');
const NO_LIBRARY = () => i18n.t('appMain:character.noLibrary');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');
const CLEANUP_PATH = '/memory?scope=uninstalled_character';
const CATALOG_SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
const STALE_PACKAGE_CHECK = () => i18n.t('appMain:shared.staleScan');
const CLEANUP_INTENT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function cleanupReply(body: unknown) {
  if (!isObject(body) || typeof body.id !== 'string' || typeof body.intent !== 'string' || !CLEANUP_INTENT.test(body.intent)) return null;
  const { id, intent, stage, detail, error } = body;
  if (stage !== 'facts' && stage !== 'state' && stage !== 'complete' && stage !== 'superseded') return null;
  const message = typeof detail === 'string' ? detail : typeof error === 'string' ? error : undefined;
  return { id, intent, stage, ...(message !== undefined && { detail: message }) };
}

/** The open panels the imports ask with; the tests answer without one. */
export interface ImportPicker {
  /** The chosen files; empty when cancelled. */
  files(o: { title: string; message: string; extensions: string[]; multiple: boolean }): Promise<string[]>;
  /** The chosen folder; null when cancelled. */
  folder(o: { title: string; message: string }): Promise<string | null>;
  /** Files, folders or both where one panel takes both, else files or a folder as `folder` says; empty when cancelled.
   *  `fromDownloads`: the panel opens in the user's 下载 folder. */
  filesOrFolder(o: { title: string; message: string; extensions: string[]; folder: boolean; fromDownloads?: boolean }): Promise<string[]>;
  /** The file to write, `name` suggested and ending in one of `extensions`; null when cancelled. */
  saveAs(o: { title: string; name: string; extensions: string[] }): Promise<string | null>;
}

/** Electron's open panel, on the focused window when there is one. */
async function openPanel(title: string, message: string, properties: ('openFile' | 'openDirectory' | 'multiSelections')[],
  extensions?: string[], fromDownloads = false): Promise<string[]> {
  const { app, BrowserWindow, dialog } = await import('electron');
  const options = { title, message, properties, filters: extensions && [fileFilter(title, extensions)],
    ...(fromDownloads && { defaultPath: app.getPath('downloads') }) };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

const electronPicker: ImportPicker = {
  files: (o) => openPanel(o.title, o.message, o.multiple ? ['openFile', 'multiSelections'] : ['openFile'], o.extensions),
  folder: async (o) => (await openPanel(o.title, o.message, ['openDirectory']))[0] ?? null,
  filesOrFolder: (o) => openPanel(o.title, o.message, filesOrFolderProperties(o.folder), o.extensions, o.fromDownloads),
  saveAs: async (o) => {
    const { BrowserWindow, dialog } = await import('electron');
    // With a filter the panel appends the extension before it asks about overwriting, on macOS and Windows alike.
    const options = { title: o.title, defaultPath: o.name, filters: [fileFilter(o.title, o.extensions)] };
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

/** Aborted at the app's quit: stops the import and export tools still running. */
const quitting = new AbortController();

/** Stops the import and export tools still running; called once as the app quits. */
export function stopTools(): void {
  quitting.abort();
}

/** The `缺 … 组件` detail the import panels are not opened with; null for none. */
function missingComponent(ctx: OpsContext): string | null {
  const id = firstMissingFrom(configStore.readStrict(ctx.config.path).missing_components);
  return id === undefined ? null : i18n.t('appMain:shared.missingComponent', { id });
}

/** A thrown failure as motion_tool's `{reason, detail}`. */
function motionFailure(e: unknown): MotionFailure {
  if (e instanceof MotionFailureError) return e.failure;
  if (e instanceof BridgeFailure) return { reason: e.code, detail: e.detail };
  return { reason: 'internal', detail: errorText(e) };
}

/** Direct motion_tool import on the current character while the switch is held, then the renderer restarts. With `expected`,
 *  `character_changed` when another character is current. */
async function importMotionWithFiles(
  ctx: OpsContext,
  kind: ImportKind,
  noLibrary: string,
  chooseFiles: () => Promise<{ source: string; extras: string[]; bgm: string | null } | null>,
  expected: string | null = null,
): Promise<Record<string, unknown>> {
  try {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new MotionFailureError({ reason: 'internal', detail: noLibrary });
    if (!link || !sw) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK() });
    return await holdingMotions(link, sw, async (character) => {
      ctx.mmdSync?.sync.checkIdle();
      const missing = missingComponent(ctx);
      if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
      if (expected !== null && character !== expected) throw new MotionFailureError({ reason: 'character_changed', detail: CHANGED() });
      const chosen = await chooseFiles();
      if (chosen === null) return { ok: false, reason: 'cancelled' };
      const action = await imports(ctx).tracker.run(kind, motionImportTitle(chosen.source), async (progress) => {
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
          motionImportArgs(dirname(catalog), character, chosen.source, chosen.extras, chosen.bgm), progress, quitting.signal);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return importedMotion(last);
      }, () => reloadAvatar(ctx, link));
      return { ok: true, action };
    }) as Record<string, unknown>;
  } catch (e) {
    return motionReply(motionFailure(e), false);
  }
}

/** agentd's import of her library motion `motion` into the current character `expected`'s motion table while the switch is held,
 *  then the renderer restarts; `title` names the import while it runs. */
async function addHerMotion(ctx: OpsContext, expected: string, motion: string, title: string): Promise<Record<string, unknown>> {
  try {
    const link = ctx.avatar, sw = ctx.switcher, agentd = ctx.agentd;
    if (!link || !sw || !agentd) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK() });
    return await holdingMotions(link, sw, async (character) => {
      if (character !== expected) throw new MotionFailureError({ reason: 'character_changed', detail: CHANGED() });
      ctx.mmdSync?.sync.checkIdle();
      const action = await imports(ctx).tracker.run('motion', title, async () => {
        const reply = await agentd.json('POST', `/motions/library/${encodeURIComponent(motion)}/table`);
        const body = reply.body ?? {};
        if (reply.status !== 200) {
          throw new MotionFailureError({ reason: typeof body.error === 'string' ? body.error : `http_${reply.status}`,
            detail: typeof body.detail === 'string' ? body.detail : '' });
        }
        return importedMotion(JSON.stringify(body));
      }, () => reloadAvatar(ctx, link));
      return { ok: true, action };
    }) as Record<string, unknown>;
  } catch (e) {
    return motionReply(motionFailure(e), false);
  }
}

export function importDroppedMotion(
  ctx: OpsContext,
  files: { source: string; bgm: string | null },
  expected: string | null = null,
): Promise<Record<string, unknown>> {
  return importMotionWithFiles(ctx, 'motion', NO_LIBRARY(), async () => ({ ...files, extras: [] }), expected);
}

/** The panels and motion_tool import on the current character while
 *  the switch is held, then the renderer restarts. `noLibrary` is the detail without a
 *  library. */
function importMotion(ctx: OpsContext, picker: ImportPicker, kind: ImportKind, motion: string[], message: string,
  noLibrary: string): Promise<Record<string, unknown>> {
  return importMotionWithFiles(ctx, kind, noLibrary, async () => {
    const paths = await picker.files({ title: i18n.t('appMain:character.importMotion'), message, extensions: motion, multiple: false });
    if (paths.length === 0) return null;
    const files = motionFiles(paths, motion);
    // Cancelling the BGM panel imports without BGM.
    const bgm = files.asksBgm ? (await picker.files({ title: i18n.t('appMain:character.chooseBgm'), message: i18n.t('appMain:character.chooseBgmMessage'),
      extensions: BGM_EXTENSIONS, multiple: false }))[0] ?? null : null;
    return { source: files.source, extras: files.extras, bgm };
  });
}

/** `importOutfit` and `removeOutfit`: `body` on the current character while the switch is held; every failure is a BridgeFailure
 *  with outfit_tool's reason. With `expected`, `character_changed` when another character is current. */
async function onOutfit<T>(ctx: OpsContext, expected: string | null,
  body: (library: string, character: string, link: NonNullable<OpsContext['avatar']>) => Promise<T>): Promise<T> {
  try {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new BridgeFailure('internal', NO_LIBRARY());
    if (!link || !sw) throw new BridgeFailure('internal', NO_LINK());
    return await holdingMotions(link, sw, (character) => {
      ctx.mmdSync?.sync.checkIdle();
      if (expected !== null && character !== expected) throw new BridgeFailure('character_changed', CHANGED());
      return body(dirname(catalog), character, link);
    });
  } catch (e) {
    if (e instanceof BridgeFailure) throw e;
    if (e instanceof MotionFailureError) throw new BridgeFailure(e.failure.reason, e.failure.detail);
    throw new BridgeFailure('internal', errorText(e));
  }
}

/** outfit_tool's import of the mod folder `choose` answers, on the current character (`expected`: onOutfit); null cancels. */
function importOutfit(ctx: OpsContext, choose: () => Promise<string | null>, expected: string | null = null): Promise<Record<string, unknown>> {
  return onOutfit(ctx, expected, async (library, character, link) => {
    const missing = missingComponent(ctx);
    if (missing !== null) throw new BridgeFailure('internal', missing);
    const source = await choose();
    if (source === null) return { ok: false, reason: 'cancelled' };
    const outfit = await imports(ctx).tracker.run('outfit', basename(source), async (progress) => {
      const { last, status, stderr } = await ctx.library!.runTool('outfit_tool.py', outfitImportArgs(library, character, source),
        progress, quitting.signal);
      if (status !== 0) throw outfitFailure(stderr, basename(source));
      return importedOutfit(last);
    }, () => reloadAvatar(ctx, link));
    return { ok: true, appearance: { id: outfit.id, name: outfit.name }, warnings: outfit.warnings };
  });
}

/** agentd's character (`GET /state`); while agentd does not answer, the switch's current one. Null for none. */
async function currentCharacter(ctx: OpsContext): Promise<string | null> {
  const read = await agentdCharacter(ctx);
  return read !== undefined ? read : ctx.switcher?.current ?? null;
}

/** agentd's `GET /state` character, null without one; undefined when it cannot be read. */
async function agentdCharacter(ctx: OpsContext): Promise<string | null | undefined> {
  try {
    const reply = await ctx.agentd?.json('GET', '/state');
    if (reply?.status === 200) {
      const character = reply.body?.character;
      if (typeof character === 'string' || character === null) return character;
    }
  } catch { /* unread */ }
  return undefined;
}

/** The directory of the library's `current.json`, which the tools take as `--library`. */
function libraryDir(ctx: OpsContext): string {
  if (!ctx.library?.catalog) throw new MotionFailureError({ reason: 'internal', detail: i18n.t('appMain:shared.noLibraryDir') });
  return dirname(ctx.library.catalog);
}

/** The current character's appearances and the layers of the one she wears, as the renderer
 *  reported them, an imported appearance with the warnings of its import report in `pkg`, each drawn one with its picture's
 *  `thumb`; nothing while it shows another character. */
function looksOf(ctx: OpsContext, root: string, id: string, pkg: CharacterPackage): Record<string, unknown> {
  const avatar = ctx.avatar;
  if (!avatar || avatar.currentCharacter !== id) return {};
  const worn = avatar.currentAppearance;
  const layers = avatar.layers.filter((l) => l.appearances === undefined || (worn !== null && l.appearances.includes(worn)))
    .map((l) => ({ id: l.id, name: l.name, visible: !avatar.hiddenLayers.includes(l.id) }));
  const overlay = pkg.overlay !== null && statSync(pkg.overlay, { throwIfNoEntry: false })?.isDirectory() === true ? pkg.overlay : null;
  const thumbs = ctx.lookThumbs?.urls({ character: id, package: pkg.path, overlay, looks: avatar.appearances.map((a) => ({ id: a.id, kind: a.kind })),
    hiddenLayers: avatar.hiddenLayers, modSettings: ctx.looks?.modSettings(id) ?? {} }) ?? {};
  const imported = importTimes(root, id);
  const appearances = avatar.appearances.map((a) => ({ id: a.id, name: a.name, desc: a.desc ?? '', ...(a.kind !== undefined ? { kind: a.kind } : {}),
    ...(a.kind === 'imported' ? { warnings: importWarnings(pkg, a.id) } : {}), ...(thumbs[a.id] !== undefined ? { thumb: thumbs[a.id] } : {}),
    ...(a.kind === 'imported' && imported.has(a.id) ? { importedAt: imported.get(a.id) } : {}) }));
  return { appearances, ...(layers.length > 0 ? { layers } : {}) };
}

/** When each live outfit import of `id` in the library at `root` was made (outfit_tool's imports.json `created_at`), by appearance; none when the record cannot be read. */
function importTimes(root: string, id: string): Map<string, number> {
  let rows: unknown;
  try {
    rows = (JSON.parse(readFileSync(join(root, 'user', id, 'imports', 'outfit', 'imports.json'), 'utf8')) as { imports?: unknown }).imports;
  } catch {
    return new Map();
  }
  const times = new Map<string, number>();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!isObject(r) || r.removed_at != null || typeof r.appearance !== 'string' || typeof r.created_at !== 'string') continue;
    const at = Date.parse(r.created_at);
    if (!Number.isNaN(at)) times.set(r.appearance, at);
  }
  return times;
}

/** `warnings` of import_outfit's report on appearance `id` in `pkg`; none when the report cannot be read. */
function importWarnings(pkg: CharacterPackage, id: string): string[] {
  let warnings: unknown;
  try {
    warnings = readEntryJson(pkg, `provenance/outfit-${id}.json`).warnings;
  } catch {
    return [];
  }
  return Array.isArray(warnings) && warnings.every((w) => typeof w === 'string') ? warnings : [];
}

/** The entry of `kind` art in `pkg` from its parsed `character.json` object; null when it has none. */
function artEntry(pkg: CharacterPackage, definition: Record<string, unknown>, kind: ArtKind): string | null {
  const ref = artReference(definition, kind);
  return ref !== null && pkg.has(ref.file) ? ref.file : null;
}

/** The package file's modification time in ms: character_library.py `_place` writes it once, at install; none when unreadable. */
function installedAt(root: string, entry: CatalogEntry): { installedAt?: number } {
  const st = statSync(join(root, ...entry.package.split('/')), { throwIfNoEntry: false });
  return st === undefined ? {} : { installedAt: Math.floor(st.mtimeMs) };
}

/** `gender`: her game data's (character.json `components.game_data`) characterGender; none when it gives none or cannot be read. */
function genderOf(pkg: CharacterPackage, definition: Record<string, unknown>): { gender?: CharacterGender } {
  const ref = fileOf(isObject(definition.components) ? definition.components.game_data : undefined);
  if (ref === null || !pkg.has(ref)) return {};
  try {
    const gender = characterGender(readEntryJson(pkg, ref));
    return gender === undefined ? {} : { gender };
  } catch {
    return {};
  }
}

/** The gender of `id` in the library `catalog` names (genderOf); none for an unknown id or a package that cannot be read. */
export function catalogGender(catalog: string, id: string): CharacterGender | undefined {
  try {
    const character = loadCatalogCharacter(catalog, id);
    return character === null ? undefined : genderOf(character.package, character.json).gender;
  } catch {
    return undefined;
  }
}

/** `imports`: her live outfit and motion imports in the library at `root` (importCounts); none when a record cannot be read. */
function importsOf(root: string, id: string, pkg: CharacterPackage): { imports?: ImportCounts } {
  const doc = (...parts: string[]): unknown => {
    const file = join(root, ...parts);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  };
  // An MMD dance's action is mmd_<identity>, its report provenance/vmd-<identity>.json (import_vmd.py).
  const baked = (action: string) => {
    const report = `provenance/vmd-${action.slice('mmd_'.length)}.json`;
    return action.startsWith('mmd_') && pkg.has(report) && readEntryJson(pkg, report).action === action;
  };
  try {
    const counts = importCounts(doc('user', id, 'imports', 'outfit', 'imports.json'), doc('user', id, 'imports', 'motion', 'imports.json'),
      doc('mmd-library', 'index.json'), baked);
    return counts === null ? {} : { imports: counts };
  } catch {
    return {};
  }
}

/** The bytes behind `characters/<id>/<kind>.png`, read from her package; null for an unknown id or a missing or refused entry. */
export function characterArt(catalog: string, id: string, kind: ArtKind): Buffer | null {
  try {
    const character = loadCatalogCharacter(catalog, id);
    const entry = character === null ? null : artEntry(character.package, character.json, kind);
    return entry === null ? null : character!.package.read(entry);
  } catch {
    return null;
  }
}

/** The package's presentation document for id (from its native bundle); null for a package without a native bundle or one
 *  that does not list id. */
function presentationOf(pkg: CharacterPackage, def: Record<string, unknown>, id: string): Record<string, unknown> | null {
  const read = (file: string) => readEntryJson(pkg, file);
  const render = isObject(def.components) ? def.components.render : undefined;
  const bundleFile = isObject(render) ? fileOf(render.native_bundle) : null;
  if (bundleFile === null) return null;
  const roles = read(bundleFile).characters;
  const packRef = fileOf((Array.isArray(roles) ? roles : []).find((c: unknown) => isObject(c) && c.id === id)?.presentation);
  if (packRef === null) return null;
  return read(posix.join(posix.dirname(bundleFile), packRef));
}

const fileOf = (ref: unknown) => (isObject(ref) && typeof ref.file === 'string' ? ref.file : null);

/** Whether the presentation document lists `interaction/stage.json` (the showcase the renderer draws in fullscreen). */
function hasStage(pkg: CharacterPackage, def: Record<string, unknown>, id: string): boolean {
  const interaction = presentationOf(pkg, def, id)?.interaction;
  return isObject(interaction) && Array.isArray(interaction.data) && interaction.data.some((d: unknown) => fileOf(d) === 'interaction/stage.json');
}

/** The emotion poses of the package's `animation/expression-availability.json` that her face can show, as
 *  `{id: pose name, name: its emotion key}` in its order; none for a package without a native bundle or the file, or an id the catalog does not list. */
function packageExpressions(catalog: string, id: string): { id: string; name: string }[] {
  const character = loadCatalogCharacter(catalog, id);
  if (character === null) return [];
  const { package: pkg, json: def } = character;
  const presentation = presentationOf(pkg, def, id);
  if (presentation === null) return [];
  const animation = presentation.animation;
  const data = isObject(animation) && Array.isArray(animation.data) ? animation.data : [];
  const ref = fileOf(data.find((d: unknown) => fileOf(d) === 'animation/expression-availability.json'));
  if (ref === null) return [];
  const poses = readEntryJson(pkg, ref).poses;
  return (Array.isArray(poses) ? poses : []).flatMap((p: unknown) => {
    if (!isObject(p) || p.adaptable !== true || typeof p.name !== 'string') return [];
    const at = p.name.indexOf(EMOTION);
    return at < 0 ? [] : [{ id: p.name, name: p.name.slice(at + EMOTION.length) }];
  });
}

/** The infix of an emotion pose's name (`data_facialmorph_emotion_happym`); the other poses are mouth shapes and gaze. */
const EMOTION = '_emotion_';

/** `motion.tryGenerate`'s seconds without a byte: agentd answers once the clip is made, after the service's cold start (up to
 *  200 s), the generate (up to 30 s) and the retarget. */
const TRY_IDLE_S = 300;
/** `mocap.captureVideo`'s seconds without a byte: agentd answers once the clip is made, after the service's cold start (up to
 *  200 s) and the analysis (up to 120 s). */
const CAPTURE_IDLE_S = 360;

/** The one-line JSON reply of `path`, read through `ndjson`, the request that takes its own idle timeout. */
async function oneLine(agentd: AgentdClient, path: string, body: unknown, idle: number):
  Promise<{ status: number; body: Record<string, unknown> | null }> {
  let made: Record<string, unknown> | null = null;
  const reply = await agentd.ndjson(path, body, (line) => { made = line; }, idle);
  return reply.status === 200 ? { status: 200, body: made } : reply;
}

/** The mocap ops' `includeHands`, `includeFace` and `animeStyle`, each a boolean when set, as agentd's fields. */
function mocapFlags(opts: Record<string, unknown>): Record<string, boolean> {
  const fields: Record<string, boolean> = {};
  for (const [flag, field] of [['includeHands', 'include_hands'], ['includeFace', 'include_face'], ['animeStyle', 'anime_style']] as const) {
    const value = opts[flag];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new BridgeFailure('invalid_args', `${flag}: boolean`);
    fields[field] = value;
  }
  return fields;
}

/** character_tool `check`'s relation of a package to the installed one of its id. */
export type PackageRelation = 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content' | 'damaged';

/** The user's live outfit and motion imports in the installed package of a candidate's id (`character_tool check`'s `installed_imports`). */
type InstalledImports = { outfits: number; motions: number };

/** One package found by `character_tool check`; `chainsLost`, `ownModel`: see web/src/bridge/character.ts. */
type PackageCandidate = { index: number; source: string; file: string } & ({ id: string; name: string; incomingVersion: string;
  installedVersion: string | null; relation: PackageRelation; installedImports: InstalledImports; chainsLost: boolean; ownModel: boolean } | { error: string });

/** A candidate after `character.importPackage({step: 'install'})`: `reason` is `not_selected`, `same` or `not_replaced` for a
 *  skipped one, the tool's failure for a failed one. `notCarriedOver` names the imports of the replaced package an installed
 *  one could not take, `chainEditsNotCarriedOver` counts its chain edits it could not take. */
export interface PackageOutcome { index: number; source: string; name: string; id: string | null;
  outcome: 'installed' | 'skipped' | 'failed'; reason?: string; detail?: string; notCarriedOver?: string[]; chainEditsNotCarriedOver?: number }

/** A model's conversion under way; once `installing` it cannot be cancelled. */
interface Conversion { task: string; stop: AbortController; installing: boolean; ended: Promise<void> }

/** character_tool exited non-zero; `stderr` is what it printed. */
class ToolError extends Error {
  readonly stderr: string;
  constructor(stderr: string) {
    super(stderr.trim());
    this.stderr = stderr;
  }
}

/** character_tool's failure: its last stderr line `<code>[: <detail>]` (protocol/errors/README.md), else `internal_error` with
 *  the end of its stderr as detail. */
function packageToolFailure(stderr: string): Failure {
  const text = stderr.replace(/\r\n/g, '\n').trim();
  const m = /^([a-z][a-z0-9_]*)(?:: (.+))?$/s.exec(text.split('\n').at(-1) ?? '');
  if (m !== null) return { code: m[1]!, ...detailField({ detail: m[2] === undefined ? undefined : detailOf(m[2]) }) };
  return { code: 'internal_error', ...detailField({ detail: detailOf([...text].slice(-MAX_DETAIL).join('')) }) };
}

const detailField = (f: { detail?: string | undefined }): { detail?: string } => (f.detail !== undefined ? { detail: f.detail } : {});

/** character_tool `check`'s rows, one per package it found among the picked paths. */
function checkedPackages(line: string): PackageCandidate[] {
  const rows = JSON.parse(line) as ({ source: string; error: string } | { source: string; id: string; name: string; incoming_version: string;
    installed_version: string | null; relation: PackageRelation; installed_imports: InstalledImports; chains_lost: boolean; own_model: boolean })[];
  return rows.map((row, index) => {
    const source = row.source, file = basename(source);
    if ('error' in row) return { index, source, file, error: row.error };
    const { id, name, incoming_version: incomingVersion, installed_version: installedVersion, relation, installed_imports: installedImports,
      chains_lost: chainsLost, own_model: ownModel } = row;
    return { index, source, file, id, name, incomingVersion, installedVersion, relation, installedImports, chainsLost, ownModel };
  });
}

/** The names `character_tool install`'s result line gives of the replaced package's imports it could not carry onto the new one. */
function notCarriedOver(line: string): string[] {
  const names = resultLine(line, 'character_tool').not_carried_over;
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
}

/** How many of the replaced package's chain edits `character_tool install`'s result line says the new one could not take, 0 too;
 *  nothing when the line does not say. */
function chainEditsNotCarriedOver(line: string): { chainEditsNotCarriedOver?: number } {
  const count = resultLine(line, 'character_tool').chain_edits_not_carried_over;
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? { chainEditsNotCarriedOver: count } : {};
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
    progress({ stage: typeof line.stage === 'string' ? line.stage as ImportStage : null, fraction: shown });
  }, VOICE_PACK_IDLE_TIMEOUT);
  if (status !== 200) throw new VoicePackFailure(typeof body?.error === 'string' ? body.error : `HTTP ${status}`, body?.detail);
  const r = result as Record<string, unknown> | null;
  if (r === null) throw new VoicePackFailure('internal_error', 'agentd ended the reply without a result line');
  if (r.ok !== true) throw new VoicePackFailure(typeof r.error === 'string' ? r.error : 'internal_error', r.detail);
  const { voice_id: voiceId, version, languages, bound } = r as { voice_id: string; version: string; languages: string[];
    bound: { voice_id: string; language: string } };
  return { voiceId, version, languages, bound: { voiceId: bound.voice_id, language: bound.language } };
}

/** The `{index, replace}` items of an install request; null when it is not a list of them. */
function packagePlan(value: unknown): { index: number; replace: boolean }[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map((v: unknown) => (isObject(v) && Number.isInteger(v.index) && typeof v.replace === 'boolean'
    ? { index: v.index as number, replace: v.replace } : null));
  return items.every((i) => i !== null) ? items as { index: number; replace: boolean }[] : null;
}

const CANCELLED = (): MotionFailure => ({ reason: 'cancelled', detail: '' });

/** Where the app instance of `supportDir` keeps the files of its running inspections and conversions. */
const modelScratch = (supportDir: string) => join(supportDir, 'tmp', 'model-import');

/** By scratch directory, the deletion of what a run the app did not end itself left there; once per launch. */
const cleaned = new Map<string, Promise<void>>();

async function cleanScratch(ctx: OpsContext, scratch: string): Promise<void> {
  try {
    if (!ctx.library || !existsSync(scratch) || readdirSync(scratch).length === 0) return;
    const { status, stderr } = await ctx.library.runTool('model_tool.py', ['clean', '--scratch', scratch], undefined, quitting.signal);
    if (status !== 0) throw new Error(stderr.trim());
  } catch (e) {
    ctx.log(`model import files not deleted: ${errorText(e)}`);
  }
}

function scratchCleaned(ctx: OpsContext, supportDir: string): Promise<void> {
  const scratch = modelScratch(supportDir);
  if (!cleaned.has(scratch)) cleaned.set(scratch, cleanScratch(ctx, scratch));
  return cleaned.get(scratch)!;
}

/** `body` with a directory of its own for the tools' files, deleted after it; its name is one `model_tool.py clean` deletes. */
async function inScratch<T>(ctx: OpsContext, body: (scratch: string) => Promise<T>): Promise<T> {
  const { supportDir } = ctx.config;
  if (supportDir === null) throw new MotionFailureError({ reason: 'internal', detail: i18n.t('appMain:shared.noSupportDir') });
  await scratchCleaned(ctx, supportDir);
  mkdirSync(modelScratch(supportDir), { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(join(modelScratch(supportDir), 'character-import-'));
  try {
    return await body(scratch);
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      ctx.log(`model import files not deleted: ${errorText(e)}`);
    }
  }
}

/** A picture a tool wrote, as the page shows it: the page reads no local file. */
const pictureData = (path: string) =>
  `data:image/${extname(path) === '.jpg' ? 'jpeg' : extname(path).slice(1)};base64,${readFileSync(path).toString('base64')}`;

/** The picture bytes one inspection reads for the page, eight of the largest a tool writes. */
const PICTURE_BUDGET = 64 * 1024 * 1024;

/** A tool's picture `path` while the pictures of the inspection fit in `budget`; null from the one that passes it on, so the page
 *  shows those files and packages without their pictures and imports them all the same. */
function withinBudget(budget: { left: number }, path: unknown): unknown {
  if (typeof path !== 'string') return path;
  if (budget.left >= 0) budget.left -= statSync(path).size;
  return budget.left >= 0 ? path : null;
}

/** What the library keeps of the model the installed character `id` was made from. */
function keptModel(library: string, id: string): { path: string; member: string; name: string; base: string } {
  const dir = join(library, 'user', id, 'imports', 'model');
  try {
    const { member, name, base } = JSON.parse(readFileSync(join(dir, 'imports.json'), 'utf8')) as
      { member: string; name: string; base: { id: string } };
    return { path: join(dir, 'source.zip'), member, name, base: base.id };
  } catch {
    throw new MotionFailureError({ reason: 'unsupported_model:no_source', detail: id });
  }
}

interface ShellMmdSyncOptions {
  /** config.json `character_catalog`. */
  catalog: string;
  /** agentd's tool with its progress lines; `signal` asks it to stop. */
  runTool(script: string, args: string[], progress: (p: ImportProgress) => void, signal: AbortSignal): Promise<ToolResult>;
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
        mmdSyncArgs(dirname(o.catalog), character), progress, signal);
      if (status === 0) return mmdSyncResult(last);
      // The next sync needs the library lock a stopped tool holds until it has exited.
      if (signal.aborted) return null;
      throw new MotionFailureError(toolFailure(stderr));
    },
    reload: o.reload, current: o.current, send: (state) => events.send(state), log: o.log,
  });
  return { sync, events };
}

/** Each ops context's end of its live follow, for what takes the screen away from motion capture. */
const liveFollowEnds = new Set<() => void>();

/** Ends every live follow at once, as the page's stop does: no picture is taken and no pose reaches her after this. */
export function endLiveFollows(): void {
  for (const end of liveFollowEnds) end();
}

export function characterOps(ctx: OpsContext, picker: ImportPicker = electronPicker): Ops {
  /** One motion_tool run on the current character at a time. */
  let held = false;
  /** The live follow at hand; its stream opens with the page's first mocap.pushFrame. */
  let following: { streamId: string; follow: LiveFollow | null; previewed: number } | null = null;

  /** Gives up the screen and her pose. */
  function releaseLive(streamId: string): void {
    ctx.mocapLive!.stop(streamId);
    ctx.mocapLive!.sendLivePose({ active: false });
    ctx.mocapLive!.setActive(false);
  }

  function endFollowing(reason = 'stream_ended'): void {
    const last = following;
    following = null;
    if (last?.follow) last.follow.end(reason);
    else if (last) releaseLive(last.streamId);
  }
  liveFollowEnds.add(() => endFollowing('capture_unavailable'));

  /** The last package check, until its install or the next check. */
  let checked: { token: string; candidates: PackageCandidate[] } | null = null;
  /** The files of the last `character.import` inspection, until the next; `rebuild`: the installed character they are the kept source of. */
  let inspected: { task: string; files: { path: string; held: HeldFile }[]; packages: PackageCandidate[]; rebuild: { id: string; name: string } | null } | null = null;
  let inspecting: AbortController | null = null;
  /** The last `character.importPackage` check started. */
  let checking: AbortController | null = null;
  let converting: Conversion | null = null;
  type Damage = { package: string };
  let damaged = new Map<string, Damage>();
  let checkingDamage: Promise<Map<string, Damage>> | null = null;
  /** The scan of the catalog at `revision`; dropped when it fails or the roster changes. */
  let scanned: { revision: number; damage: Promise<Map<string, Damage>> } | null = null;

  /** A single probe for concurrent roster reads. Keeps the CLI's recovery decision separate from art/preview availability. */
  function scanDamage(catalog: string): Promise<Map<string, Damage>> {
    if (checkingDamage) return checkingDamage;
    checkingDamage = ctx.library!.runTool('character_tool.py', ['damage', '--library', dirname(catalog)]).then((reply) => {
      if (reply.status !== 0) throw new ToolError(reply.stderr);
      const rows = JSON.parse(reply.last) as { id: string; package: string }[];
      return new Map(rows.map((row) => [row.id, { package: row.package }]));
    }).finally(() => { checkingDamage = null; });
    return checkingDamage;
  }

  /** `scanDamage` once per catalog revision; a failed scan runs again at the next read. */
  function revisionDamage(catalog: string, revision: number): Promise<Map<string, Damage>> {
    if (scanned?.revision === revision) return scanned.damage;
    const damage = scanDamage(catalog);
    const entry = { revision, damage };
    scanned = entry;
    damage.catch(() => { if (scanned === entry) scanned = null; });
    return damage;
  }

  function rosterChanged(): void {
    scanned = null;
    ctx.library!.rosterChanged();
  }

  /** The page's roster is not the disk's: its next read scans again, as a package can be repaired or break at one revision. */
  function catalogChanged() {
    scanned = null;
    return { ok: false, reason: CATALOG_CHANGED } as const;
  }

  async function tool(args: string[]): Promise<Record<string, unknown>> {
    const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', args);
    if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
    return resultLine(last);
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
        if (character === null) throw new MotionFailureError({ reason: 'internal', detail: NOT_LINKED() });
        if (character !== expected) throw new MotionFailureError({ reason: 'character_changed', detail: CHANGED() });
        return motionReply(await body(library, character), true);
      };
      if (!edits) return await current();
      if (held || sw?.busy || sw?.held) throw new MotionFailureError({ reason: 'busy', detail: i18n.t('appMain:shared.switchingOrImporting') });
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
      return motionReply(motionFailure(e), false);
    }
  }

  /** The current character; `character_changed` when it is not `expected` (null: any). */
  async function playlistCharacter(expected: string): Promise<string> {
    const character = await currentCharacter(ctx);
    if (character === null) throw new BridgeFailure('failed', NOT_LINKED());
    if (character !== expected) throw new BridgeFailure('character_changed', CHANGED());
    return character;
  }

  /** Agentd finishes only the cleanup recorded by this removal, even if a retry outlives the package. */
  async function forgetCharacter(id: string, intent: string) {
    let detail: string = i18n.t('appMain:character.cleanupUnconfirmed');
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
      return { ok: false, reason: i18n.t('appMain:character.cleanupUnconfirmed') };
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
    // The check is the last one started from here on, also while its panel is open.
    checking?.abort();
    const stop = checking = new AbortController(), signal = AbortSignal.any([stop.signal, quitting.signal]);
    const paths = await picker.filesOrFolder({ title: i18n.t('appMain:character.importPacks'),
      message: i18n.t('appMain:character.importPacksMessage'),
      extensions: ['acchar'],
      folder, fromDownloads: true });
    if (signal.aborted || paths.length === 0) return { ok: false, reason: 'cancelled' };
    try {
      // character_tool finds the packages in a picked folder.
      const reply = await ctx.library!.runTool('character_tool.py', ['check', ...paths, '--library', library], undefined, signal);
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      if (reply.status !== 0) throw new ToolError(reply.stderr);
      const candidates = checkedPackages(reply.last);
      if (candidates.length === 0) return { ok: false, reason: i18n.t('appMain:character.noPacks') };
      checked = { token: randomUUID(), candidates };
      return { ok: true, token: checked.token, candidates };
    } catch (e) {
      if (signal.aborted) return { ok: false, reason: 'cancelled' };
      const failure = e instanceof ToolError ? packageToolFailure(e.stderr) : { code: 'internal_error', detail: errorText(e) };
      importFailed(paths.join(' '), failure);
      return { ok: false, reason: failure.code, ...detailField(failure) };
    }
  }

  /** The library has new packages: the roster and the preview read them, a repaired role recovers, and she restarts when what she
   *  shows was replaced. */
  async function published(o: { installed: number; replaced: string[]; repaired: string[]; unconfirmed: boolean; hold: CharacterHold | null }): Promise<void> {
    rosterChanged();
    ctx.preview?.packagesChanged();
    if (o.installed === 0) return;
    for (const id of o.repaired) {
      const recovery = await ctx.library!.recoverRole?.(id, true, o.hold ?? undefined);
      if (recovery != null) {
        if (!recovery.ok) ctx.log(`character recovery ${id}: ${recovery.reason}`);
        return;
      }
    }
    // A generic child restart resolves the refreshed roster's default again.
    if (o.unconfirmed) return;
    const current = await currentCharacter(ctx);
    // A renderer stopped for want of a character starts on the new roster; one showing a replaced package, on its new one.
    if (current === null && ctx.supervisor) {
      ctx.log('first character imported: restarting children');
      ctx.supervisor.restart();
      ctx.supervisor.restartAvatar?.();
    } else {
      if (o.repaired.length > 0 && ctx.supervisor?.state().kind !== 'running') ctx.supervisor?.restart();
      if (o.repaired.length > 0 && ctx.supervisor && ctx.supervisor.avatar().kind !== 'running') ctx.supervisor.restartAvatar?.();
      else if (current !== null && o.replaced.includes(current) && ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
    }
  }

  /** What the file or folder `path` holds; a tool that fails says why in `error`. */
  async function inspectFile(library: string, path: string, member: string | null, base: string | null, signal: AbortSignal,
    budget: { left: number }): Promise<HeldFile> {
    try {
      return await inScratch(ctx, async (scratch) => {
        const { last, status, stderr } = await ctx.library!.runTool('model_tool.py', inspectArgs(library, scratch, path, member, base), undefined, signal);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr, null));
        const o = resultLine(last, 'model_tool');
        if (isObject(o.info)) o.info = { ...o.info, thumbnail: withinBudget(budget, o.info.thumbnail) };
        return inspectedFile(JSON.stringify(o), pictureData);
      });
    } catch (e) {
      const { reason: code, detail } = motionFailure(e);
      return { kind: null, also: [], model: null, error: { code, detail } };
    }
  }

  /** character_tool check of the packages at `paths`, each with what the import window shows of it. */
  async function inspectPackages(library: string, paths: string[], signal: AbortSignal, budget: { left: number }): Promise<PackageCandidate[]> {
    return inScratch(ctx, async (scratch) => {
      const { last, status, stderr } = await ctx.library!.runTool('character_tool.py', ['check', ...paths, '--library', library, '--scratch', scratch],
        undefined, signal);
      if (status !== 0) {
        const { code, detail } = packageToolFailure(stderr);
        throw new MotionFailureError({ reason: code, detail: detail ?? '' });
      }
      const rows = JSON.parse(last) as Record<string, unknown>[];
      return checkedPackages(last).map((c) => {
        if ('error' in c) return c;
        const row = rows[c.index]!;
        return { ...c, about: heldPackage({ ...row, head: withinBudget(budget, row.head), portrait: withinBudget(budget, row.portrait) }, pictureData) };
      });
    });
  }

  /** The inspection as the page gets it: the packages by candidate, every other file by its index. */
  function inspectionReply({ task, files, packages }: NonNullable<typeof inspected>): Record<string, unknown> {
    return { ok: true, task, packages,
      files: files.flatMap(({ path, held }, index) => (held.kind === 'package' ? [] : [{ index, file: basename(path), ...held }])) };
  }

  /** `character.import`'s first step; `null` for a request that is none of its forms. The last one started wins. */
  async function inspectImport(library: string, request: Record<string, unknown>, dropped: unknown, page: PageSession): Promise<Record<string, unknown> | null> {
    const { folder, drop, rebuild, task, index, member } = request;
    let paths: string[] = [], pick: boolean | null = null, base: string | null = null, kept: ReturnType<typeof keptModel> | null = null;
    const again = typeof task === 'string' && typeof member === 'string' ? inspected : null;
    if (typeof task === 'string') {
      if (typeof member !== 'string' || !Number.isInteger(index)) return null;
      const file = again?.task === task ? again.files[index as number] : undefined;
      if (file === undefined) throw new MotionFailureError(SCAN_GONE());
      paths = [file.path];
    } else if (typeof rebuild === 'string' && /^[a-z0-9_]+$/.test(rebuild)) {
      kept = keptModel(library, rebuild);
      paths = [kept.path];
      base = kept.base;
    } else if (typeof drop === 'string') {
      paths = takeDropped(droppedImports, ctx, drop) ?? [];
    } else if (Array.isArray(dropped)) {
      paths = dropped.filter((path): path is string => typeof path === 'string' && path !== '');
    } else if (typeof folder === 'boolean') pick = folder;
    else return null;
    if (pick === null && paths.length === 0) throw new MotionFailureError(CANCELLED());
    // The request is the last one started from here on, also while its panel is open.
    inspecting?.abort();
    const stop = inspecting = new AbortController(), signal = AbortSignal.any([stop.signal, quitting.signal]);
    const generation = page.generation;
    if (pick !== null) {
      const title = i18n.t('appMain:character.importFiles');
      paths = await picker.filesOrFolder({ title, message: title, extensions: IMPORT_EXTENSIONS, folder: pick });
      if (signal.aborted || paths.length === 0) throw new MotionFailureError(CANCELLED());
    }
    base ??= await currentCharacter(ctx);
    const files: { path: string; held: HeldFile }[] = [], budget = { left: PICTURE_BUDGET };
    for (const path of paths) {
      files.push({ path, held: await inspectFile(library, path, kept?.member ?? (again ? member as string : null), base, signal, budget) });
      if (signal.aborted) throw new MotionFailureError(CANCELLED());
    }
    if (again) {
      again.files[index as number] = files[0]!;
      return inspectionReply(again);
    }
    const holding = files.filter((f) => f.held.kind === 'package').map((f) => f.path);
    const packages = holding.length > 0 ? await inspectPackages(library, holding, signal, budget) : [];
    if (signal.aborted || page.generation !== generation) throw new MotionFailureError(CANCELLED());
    const made = inspected = { task: randomUUID(), files, packages, rebuild: kept && { id: rebuild as string, name: kept.name } };
    if (packages.length > 0) checked = { token: made.task, candidates: packages };
    // It ends with the page document that asked for it.
    page.subscribe(generation, 'character.import', 0, { subscribe: () => () => letGo(made.task) });
    return inspectionReply(made);
  }

  /** Drops the inspection `task` and its package check, files and pictures. */
  function letGo(task: string): void {
    if (inspected?.task === task) inspected = null;
    if (checked?.token === task) checked = null;
  }

  /** Converts the model outside the switch, which a page may use meanwhile, then installs the package holding it. */
  async function importModel(library: string, task: string, name: string, base: string,
    from: { source: string; member: string; name: string } | { rebuild: string }): Promise<Record<string, unknown>> {
    if (converting !== null) throw new MotionFailureError({ reason: 'busy', detail: i18n.t('appMain:shared.switchingOrImporting') });
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    const run: Conversion = { task, stop: new AbortController(), installing: false, ended };
    converting = run;
    const signal = AbortSignal.any([run.stop.signal, quitting.signal]);
    let hold: CharacterHold | null = null, lost: string[] = [], chains: { chainEditsNotCarriedOver?: number } = {};
    try {
      const made = await imports(ctx).tracker.run('package', name, (progress) => inScratch(ctx, async (scratch) => {
        const { last, status, stderr } = await ctx.library!.runTool('model_tool.py', convertArgs(library, scratch, join(scratch, 'made.acchar'), base, from),
          (p) => progress({ ...p, fraction: p.fraction * 0.95 }), signal);
        if (signal.aborted) {
          // Ended without a signal to its handler, the tool deleted nothing.
          if (ctx.platform === 'windows') await cleanScratch(ctx, scratch);
          throw new MotionFailureError(CANCELLED());
        }
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr, null));
        const model = convertedModel(last);
        while (ctx.switcher && (hold = ctx.switcher.hold()) === null) {
          await sleep(100, signal);
          if (signal.aborted) throw new MotionFailureError(CANCELLED());
        }
        run.installing = true;
        progress({ stage: 'publish', fraction: 0.95 });
        const reply = await ctx.library!.runTool('character_tool.py', ['install', model.package, '--library', library, '--model', model.model,
          ...('rebuild' in from ? ['--replace'] : [])], (p) => progress({ stage: 'publish', fraction: 0.95 + 0.05 * p.fraction }), quitting.signal);
        if (reply.status !== 0) {
          const { code, detail } = packageToolFailure(reply.stderr);
          if (code === CATALOG_SYNC_UNCONFIRMED) await published({ installed: 0, replaced: [], repaired: [], unconfirmed: true, hold });
          throw new MotionFailureError({ reason: code, detail: detail ?? '' });
        }
        lost = notCarriedOver(reply.last);
        chains = chainEditsNotCarriedOver(reply.last);
        return model;
      }), () => published({ installed: 1, replaced: 'rebuild' in from ? [from.rebuild] : [], repaired: [], unconfirmed: false, hold }));
      return { ok: true, id: made.character, name: made.name, leftOut: made.leftOut, ...(lost.length > 0 ? { notCarriedOver: lost } : {}),
        ...chains };
    } catch (e) {
      const { reason: code, detail } = motionFailure(e);
      if (code !== 'cancelled' && code !== 'busy') importFailed('rebuild' in from ? from.rebuild : from.source, { code, detail });
      throw e;
    } finally {
      (hold as CharacterHold | null)?.release();
      converting = null;
      end();
    }
  }

  /** `character.import`'s second step: `items` of the inspected packages, or the file `index` (dances: the files `indices`) as one
   *  of the kinds it holds. */
  async function startImport(catalog: string, request: Record<string, unknown>): Promise<unknown> {
    if (inspected === null || inspected.task !== request.task) throw new MotionFailureError(SCAN_GONE());
    const { task, files, rebuild } = inspected;
    if (request.items !== undefined) {
      const items = packagePlan(request.items);
      if (items === null) return null;
      const reply = await installPackages(catalog, task, items);
      // An inspection of packages alone has nothing left to import once its check is used.
      if (checked?.token !== task && files.every((f) => f.held.kind === 'package')) letGo(task);
      return reply;
    }
    const kind = request.as;
    const chosen = (kind !== 'dance' ? [request.index] : Array.isArray(request.indices) ? request.indices : []).map((i) => files[i as number]);
    const known = chosen.filter((f) => f !== undefined && (kind === f.held.kind || f.held.also.some((k) => k === kind))) as typeof files;
    const [file] = known;
    if (file === undefined || known.length !== chosen.length) return null;
    const { character } = request;
    if ((kind === 'motion' || kind === 'outfit') && typeof character !== 'string') return null;
    switch (kind) {
      case 'motion': return importDroppedMotion(ctx, { source: file.path, bgm: null }, character as string);
      // The dance page's mmd.scan takes the files together, as those of a drop.
      case 'dance': return { ok: true, drop: handDroppedDance(ctx, known.map((f) => f.path)) };
      case 'outfit': return importOutfit(ctx, async () => file.path, character as string);
      case 'model': {
        const name = rebuild?.name ?? motionTitle(request.name), base = motionID(request.base);
        if (name === null || base === null) return null;
        return importModel(dirname(catalog), task, name, base,
          rebuild ? { rebuild: rebuild.id } : { source: file.path, member: file.held.model!.member as string, name });
      }
      default: return null;
    }
  }

  /** Stops the conversion `task` and answers once its processes and files are gone; false once it installs, or when none runs. */
  async function cancelImport(task: string): Promise<{ ok: boolean }> {
    const run = converting;
    if (run === null || run.task !== task || run.installing) return { ok: false };
    run.stop.abort();
    await run.ended;
    letGo(task);
    return { ok: true };
  }

  /** Whether the installed packages the candidates `todo` replace, and the packages replacing them, are still those their check
   *  showed the cost of replacing. */
  async function sameInstalled(library: string, todo: PackageCandidate[]): Promise<boolean> {
    const replacing = todo.filter((c) => !('error' in c) && c.relation !== 'new');
    if (replacing.length === 0) return true;
    const reply = await ctx.library!.runTool('character_tool.py', ['check', ...replacing.map((c) => c.source), '--library', library],
      undefined, quitting.signal);
    if (reply.status !== 0) {
      ctx.log(`character import check before install failed: ${packageToolFailure(reply.stderr).code}`);
      return false;
    }
    const shown = (c: PackageCandidate | undefined) => (c === undefined || 'error' in c ? null
      : JSON.stringify([c.id, c.name, c.incomingVersion, c.relation, c.installedVersion, c.ownModel, c.chainsLost, c.installedImports.outfits,
        c.installedImports.motions]));
    const now = checkedPackages(reply.last);
    return replacing.every((c) => shown(now.find((n) => n.source === c.source)) === shown(c));
  }

  async function installPackages(catalog: string, token: string, items: { index: number; replace: boolean }[]): Promise<unknown> {
    if (checked === null || checked.token !== token) return { ok: false, reason: STALE_PACKAGE_CHECK() };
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
      await published({ installed, replaced, repaired, unconfirmed, hold: hold ?? null });
    };
    const hold = sw?.hold();
    if (sw && !hold) return { ok: false, reason: i18n.t('appMain:shared.switchingOrImporting') };
    checked = null;
    try {
      // Another window may have installed over them since; the hold keeps every other install out from here on.
      if (!(await sameInstalled(library, todo))) return { ok: false, reason: STALE_PACKAGE_CHECK() };
      for (const c of candidates) {
        const base = { index: c.index, source: c.source, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
        const step = plan(c);
        if ('error' in c) results.push({ ...base, outcome: 'failed', reason: c.error });
        else if (step !== 'install') results.push({ ...base, outcome: 'skipped', reason: step! });
        else {
          const i = todo.indexOf(c), replace = c.relation !== 'new';
          let lost: string[] = [], chains: { chainEditsNotCarriedOver?: number } = {};
          try {
            await imports(ctx).tracker.run('package', i18n.t('appMain:character.packProgress', { index: i + 1, total: todo.length, name: c.name }), async (progress) => {
              const reply = await ctx.library!.runTool('character_tool.py', ['install', c.source, '--library', library, '--expect', c.id,
                ...(replace ? ['--replace'] : []),
                ...(c.relation === 'damaged' ? ['--repair'] : [])], progress, quitting.signal);
              if (reply.status !== 0) throw new ToolError(reply.stderr);
              lost = notCarriedOver(reply.last);
              chains = chainEditsNotCarriedOver(reply.last);
              installed += 1;
              if (c.relation === 'damaged') { repaired.push(c.id); damaged.delete(c.id); }
              if (replace) replaced.push(c.id);
            }, () => (i === todo.length - 1 ? finish() : Promise.resolve()));
            results.push({ ...base, outcome: 'installed', ...(lost.length > 0 ? { notCarriedOver: lost } : {}), ...chains });
          } catch (e) {
            if (!(e instanceof ToolError)) results.push({ ...base, outcome: 'failed', reason: errorText(e) });
            else {
              const failure = packageToolFailure(e.stderr);
              importFailed(c.source, failure);
              if (failure.code === CATALOG_SYNC_UNCONFIRMED) {
                unconfirmed = true;
                damaged.delete(c.id);
                results.push({ ...base, outcome: 'failed', reason: CATALOG_SYNC_UNCONFIRMED });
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

  if (ctx.surface === 'main' && ctx.config.supportDir !== null) void scratchCleaned(ctx, ctx.config.supportDir);

  return {
    'character.list': async () => {
      const catalog = ctx.library?.catalog;
      if (!catalog) throw new BridgeFailure('failed', i18n.t('appMain:shared.noLibraryDir'));
      const current = await currentCharacter(ctx);
      const doc = readCatalogDocument(catalog);
      // A copy: the read failures below join it, not the revision's scan.
      damaged = doc.entries.length === 0 ? new Map() : new Map(await revisionDamage(catalog, doc.revision).catch((e: unknown) => {
        ctx.log(`character damage scan failed: ${errorText(e)}`);
        return new Map<string, Damage>();
      }));
      const damagedEntry = (entry: CatalogEntry) => {
        let listed = characterEntry({ id: entry.id }, entry.id, false);
        try {
          listed = characterEntry(readCatalogEntry(doc.root, entry).json, entry.id, false);
        } catch { /* the unrecoverable label is still named by the catalog ID */ }
        return { ...listed, ...installedAt(doc.root, entry), damaged: true };
      };
      return doc.entries.map((entry) => {
        if (damaged.get(entry.id)?.package === entry.package) return damagedEntry(entry);
        let read: ReturnType<typeof readCatalogEntry>;
        try {
          read = readCatalogEntry(doc.root, entry);
        } catch {
          // Whether or not the scan marked it, as the scan would list it.
          damaged.set(entry.id, { package: entry.package });
          return damagedEntry(entry);
        }
        const { package: pkg, json: parsed } = read;
        const active = entry.id === current;
        // A missing head or portrait is left out.
        const art = Object.fromEntries((['head', 'portrait'] as const).filter((kind) => artEntry(pkg, parsed, kind) !== null)
          .map((kind) => [kind, `${SCHEME}://${HOST}/characters/${entry.id}/${kind}.png`]));
        // character_library.py `view()`'s version: the package's character.json `version`.
        const { version } = parsed as { version?: unknown };
        let stage = false;
        try {
          stage = hasStage(pkg, parsed, entry.id);
        } catch { /* an unreadable bundle or presentation document: no showcase */ }
        // Readable here, yet the renderer did not load it.
        const loadFailure = ctx.library?.unloadable?.(entry.id, entry.package) ?? null;
        const listed = { ...characterEntry(parsed, entry.id, active), version: typeof version === 'string' ? version : '', stage, ...art,
          bytes: pkg.bytes(), ...installedAt(doc.root, entry), ...importsOf(doc.root, entry.id, pkg), ...genderOf(pkg, parsed),
          ...(isObject(parsed.origin) ? { origin: parsed.origin } : {}), ...(loadFailure !== null && { loadFailure }) };
        return active ? { ...listed, ...looksOf(ctx, doc.root, entry.id, pkg) } : listed;
      });
    },
    /** A .acchar package file, installed with character_tool; agentd started on an empty library has no
     *  mouth, persona or state to switch, so it starts again on the new one. */
    'character.switchTo': async ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'character id');
      if (damaged.has(id)) return { ok: false, stage: 'prepare', reason: 'invalid_package' };
      const recovery = await ctx.library?.recoverRole?.(id);
      if (recovery != null) return recovery;
      if (!ctx.switcher) throw new BridgeFailure('unavailable', NOT_LINKED());
      const outcome = await ctx.switcher.switchOutcome(id);
      switch (outcome.kind) {
        case 'switched': return { ok: true };
        case 'failed': return { ok: false, stage: outcome.stage, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
        case 'superseded': return { ok: false, stage: 'prepare', reason: 'superseded' };
        case 'noAvatar': throw new BridgeFailure('unavailable', NOT_LINKED());
      }
    },
    /** `{step: 'check', folder}`: the packages picked (files, folders or both; on Windows the one `folder` says), each with its
     *  relation to the installed one, and the install's token. `{step: 'install', token, items: [{index, replace}]}`: each listed
     *  candidate in turn, the installed one replaced where `replace`; one roster refresh and at most one restart for the batch. */
    'character.importPackage': async ([request]) => {
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: i18n.t('appMain:shared.noLibraryDir') };
      // The install's failure.
      const missing = missingComponent(ctx);
      if (missing !== null) return { ok: false, reason: i18n.t('appMain:character.importFailed', { error: missing }) };
      if (isObject(request) && request.step === 'check' && typeof request.folder === 'boolean') {
        return checkPackages(dirname(catalog), request.folder);
      }
      const token = isObject(request) && request.step === 'install' ? request.token : undefined;
      const items = typeof token === 'string' ? packagePlan((request as Record<string, unknown>).items) : null;
      if (typeof token !== 'string' || items === null) throw new BridgeFailure('bad_args', 'character.importPackage');
      return installPackages(catalog, token, items);
    },
    /** The one import of any file or folder. `{step: 'inspect'}` tells what each holds, by a panel (`folder`), a drop on her (`drop`,
     *  its token), a drop on the page (`paths`, from the preload), the source kept of an installed character (`rebuild`, its id) or
     *  another model file of an inspected one (`task`, `index`, `member`). `{step: 'start', task}` imports the packages `items`, or the
     *  file `index` `as` a kind it holds: a model with its `name` and `base`, a motion or an outfit for `character`, else
     *  `character_changed`. Dances start together by their `indices` and answer the `drop` token their page scans.
     *  `{step: 'cancel', task}` stops a model's conversion. */
    'character.import': async ([request, paths], page) => {
      const bad = new BridgeFailure('bad_args', 'character.import');
      if (!isObject(request)) throw bad;
      if (request.step === 'cancel' && typeof request.task === 'string') return cancelImport(request.task);
      let reply: unknown = null;
      try {
        const catalog = ctx.library?.catalog;
        if (!catalog) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY() });
        const missing = missingComponent(ctx);
        if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
        if (request.step === 'inspect') reply = await inspectImport(dirname(catalog), request, paths, page);
        else if (request.step === 'start') reply = await startImport(catalog, request);
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
      if (reply === null) throw bad;
      return reply;
    },
    /** Uninstalls `id`'s package; with `forget` agentd also deletes her memory facts and state, else they stay. The current
     *  character is first switched to the default, or to the first other one when she is the default; with the last one gone
     *  agentd and the renderer start again on the empty library. A damaged package needs separate confirmation and never forgets. */
    'character.removePackage': async ([of, forget]) => {
      const removingDamage = isObject(of) && of.damaged === true;
      if (isObject(of) && forget === undefined) {
        if (!removingDamage && of.recover === true) return recoverUninstallCleanups();
        const id = motionID(of.id), intent = of.intent;
        if (!removingDamage && id !== null && typeof intent === 'string' && CLEANUP_INTENT.test(intent)) {
          return { ok: true, cleanup: await forgetCharacter(id, intent) };
        }
      }
      const id = motionID(removingDamage ? of.id : of);
      if (id === null || (forget !== undefined && (removingDamage || typeof forget !== 'boolean')) ||
          (removingDamage && Object.keys(of).some((key) => key !== 'id' && key !== 'damaged'))) {
        throw new BridgeFailure('bad_args', 'character.removePackage');
      }
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: i18n.t('appMain:shared.noLibraryDir') };
      const intent = forget === true ? randomUUID() : null;
      const runtime = ctx.agentd?.runtimePath;
      if (intent !== null && !runtime) return { ok: false, reason: i18n.t('appMain:character.noStateDir') };
      const sw = ctx.switcher;
      if (sw && (sw.busy || sw.held)) return { ok: false, reason: i18n.t('appMain:shared.switchingOrImporting') };
      try {
        ctx.mmdSync?.sync.checkIdle();
      } catch (e) {
        if (e instanceof MotionFailureError) return { ok: false, ...e.failure };
        throw e;
      }
      const hold = sw?.hold();
      if (sw && !hold) return { ok: false, reason: i18n.t('appMain:shared.switchingOrImporting') };
      let cleanup: Awaited<ReturnType<typeof forgetCharacter>> | undefined;
      try {
        const doc = readCatalogDocument(catalog);
        const selectedDamage = damaged.get(id);
        const knownDamage = selectedDamage !== undefined && doc.entries.some((entry) => entry.id === id && entry.package === selectedDamage.package);
        if (removingDamage !== knownDamage) return catalogChanged();
        const entry = doc.entries.find((e) => e.id === id);
        if (!removingDamage && entry) {
          // A healthy package that broke since the page read it.
          try {
            readCatalogEntry(doc.root, entry);
          } catch {
            return catalogChanged();
          }
        }
        const others = doc.entries.map((e) => e.id).filter((x) => x !== id);
        const read = others.length > 0 ? await agentdCharacter(ctx) : null;
        // Neither agentd nor a linked renderer says who she is now: the one removed may be the one agentd speaks as.
        if (!removingDamage && read === undefined && ctx.agentd && sw && sw.current === null) return { ok: false, reason: NOT_LINKED() };
        let current = read !== undefined ? read : sw?.current ?? null;
        if (!removingDamage && current === id) {
          // Without a linked renderer the switch only remembers the target and answers switched while agentd stays on her.
          if (!hold || sw!.current === null) return { ok: false, reason: NOT_LINKED() };
          const target = doc.defaultCharacter !== null && others.includes(doc.defaultCharacter) ? doc.defaultCharacter : others[0]!;
          const outcome = await hold.switchOutcome(target);
          if (outcome.kind === 'failed') return { ok: false, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
          if (outcome.kind !== 'switched') return { ok: false, reason: outcome.kind === 'noAvatar' ? NOT_LINKED() : CHANGED() };
          current = target;
        }
        const args = ['remove', id, '--library', dirname(catalog)];
        if (removingDamage) {
          if (!(await scanDamage(catalog)).has(id)) return catalogChanged();
          if (!await ctx.confirm(i18n.t('appMain:character.confirmRemoveDamaged', { id }))) {
            return { ok: false, reason: 'cancelled' };
          }
          args.push('--damaged');
        }
        if (intent !== null) args.push('--cleanup', dirname(runtime!), intent);
        const reply = await ctx.library!.runTool('character_tool.py', args);
        if (reply.status !== 0) {
          const failure = packageToolFailure(reply.stderr);
          if (failure.code === CATALOG_SYNC_UNCONFIRMED) {
            damaged.delete(id);
            rosterChanged();
            ctx.preview?.packagesChanged();
            ctx.log(`character removal ${id}: ${CATALOG_SYNC_UNCONFIRMED}`);
            return { ok: false, reason: CATALOG_SYNC_UNCONFIRMED };
          }
          return { ok: false, reason: failure.code, ...detailField(failure) };
        }
        let ids: unknown;
        try { ids = resultLine(reply.last).ids; } catch { /* Validate the result below. */ }
        if (!Array.isArray(ids) || ids.some((entry) => motionID(entry) === null || entry === id)) {
          // The removal is committed: the roster is read again before the failure is reported.
          damaged.delete(id);
          rosterChanged();
          ctx.preview?.packagesChanged();
          ctx.log(`character removal ${id}: no valid roster in the tool's reply`);
          return { ok: false, reason: 'internal_error', detail: i18n.t('appMain:character.noRoster') };
        }
        const emptied = ids.length === 0;
        damaged.delete(id);
        rosterChanged();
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
    /** Writes `id`'s package as a `.acchar` where the user chooses, without the appearances imported on this
     *  machine (`stripped` counts them); an existing file there is replaced only once the export has succeeded. */
    'character.exportPackage': async ([of]) => {
      const id = motionID(of);
      if (id === null) throw new BridgeFailure('bad_args', 'character.exportPackage');
      const catalog = ctx.library?.catalog;
      if (!catalog) return { ok: false, reason: i18n.t('appMain:shared.noLibraryDir') };
      const missing = missingComponent(ctx);
      if (missing !== null) return { ok: false, reason: i18n.t('appMain:character.exportFailed', { error: missing }) };
      const found = loadCatalogCharacter(catalog, id);
      if (found === null) return { ok: false, reason: 'unknown_character', detail: id };
      const version = typeof found.json.version === 'string' ? found.json.version : '';
      const chosen = await picker.saveAs({ title: i18n.t('appMain:character.exportPack'), name: `${id}-${version}.acchar`, extensions: ['acchar'] });
      if (chosen === null) return { ok: false, reason: 'cancelled' };
      const file = /\.acchar$/i.test(chosen) ? chosen : `${chosen}.acchar`;
      const sw = ctx.switcher;
      // An install over her package while the export reads it would delete files under it.
      if (sw && (sw.busy || sw.held)) return { ok: false, reason: i18n.t('appMain:shared.switchingOrImporting') };
      // character_tool refuses an existing output, and a failed export must not cost the file already there.
      const partial = join(dirname(file), `.${randomUUID()}.acchar`);
      if (sw) sw.held = true;
      try {
        const reply = await ctx.library!.runTool('character_tool.py', ['export', id, '--library', dirname(catalog), '--output', partial],
          undefined, quitting.signal);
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
      i18n.t('appMain:character.motionFiles'), NO_LIBRARY()),
    'character.addHerMotion': ([of, id, title]) => {
      const expected = motionID(of), motion = motionID(id);
      if (expected === null || motion === null || typeof title !== 'string') throw new BridgeFailure('bad_args', 'character.addHerMotion');
      return addHerMotion(ctx, expected, motion, title);
    },
    'character.importOutfit': () => importOutfit(ctx, () => picker.folder({ title: i18n.t('appMain:character.importOutfit'),
      message: i18n.t('appMain:character.importOutfitMessage') })),
    'character.removeOutfit': ([of, id]) => {
      // C3 appearance ids are 1–64 bytes, as action ids are.
      const expected = motionID(of), appearance = motionID(id);
      if (expected === null || appearance === null) throw new BridgeFailure('bad_args', 'character.removeOutfit');
      return onOutfit(ctx, expected, async (library, character, link) => {
        const { status, stderr } = await ctx.library!.runTool('outfit_tool.py', outfitRemoveArgs(library, character, appearance));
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
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('bad_args', 'character.listImportedMotions');
      return onCurrent(expected, false, async (library, character) => ({
        motions: importedMotions(await tool(['list', '--library', library, '--character', character])),
      }));
    },
    'character.renameMotion': ([of, id, title]) => {
      const expected = motionID(of), action = motionID(id), name = motionTitle(title);
      if (expected === null || action === null || name === null) throw new BridgeFailure('bad_args', 'character.renameMotion');
      return onCurrent(expected, true, async (library, character) => {
        ctx.mmdSync?.sync.checkIdle();
        const line = await tool(['rename', '--library', library, '--character', character, `--action=${action}`, `--title=${name}`]);
        if (ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
        return { id: action, title: line.title as string };
      });
    },
    'character.removeMotion': ([of, id]) => {
      const expected = motionID(of), action = motionID(id);
      if (expected === null || action === null) throw new BridgeFailure('bad_args', 'character.removeMotion');
      return onCurrent(expected, true, async (library, character) => {
        ctx.mmdSync?.sync.checkIdle();
        await tool(['remove', '--library', library, '--character', character, `--action=${action}`]);
        // So the stored switch table does not keep ids past C3's 192-entry cap.
        configStore.update(ctx.config.path, (config) => {
          const all = config.action_switches;
          const table = typeof all === 'object' && all !== null ? (all as Record<string, unknown>)[character] : undefined;
          if (typeof table !== 'object' || table === null || !(action in table)) return null;
          delete (table as Record<string, unknown>)[action];
          return config;
        });
        if (ctx.avatar) await reloadAvatar(ctx, ctx.avatar);
        return { id: action };
      });
    },
    'character.importState': () => imports(ctx).tracker.state,
    'character.onImport': watch('character.onImport', imports(ctx).events),
    'character.onLooks': watch('character.onLooks', ctx.lookThumbs?.events ?? silentSource),
    'character.getPlaylist': async ([of]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      await playlistCharacter(expected);
      const list = decodePlaylist(configStore.readStrict(ctx.config.path).motion_playlist);
      return { items: list.items, loop: list.loop, speed: list.speed };
    },
    'character.setPlaylist': async ([of, value]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      const list = playlistArg(value);
      await playlistCharacter(expected);
      configStore.update(ctx.config.path, (config) => ({ ...config, motion_playlist: list }));
      return { ok: true };
    },
    'character.expressions': async () => {
      const catalog = ctx.library?.catalog;
      if (!catalog) throw new BridgeFailure('failed', NO_LIBRARY());
      const character = await currentCharacter(ctx);
      if (character === null) throw new BridgeFailure('failed', NOT_LINKED());
      try {
        return packageExpressions(catalog, character);
      } catch (e) {
        throw new BridgeFailure('failed', i18n.t('appMain:character.expressionsFailed', { error: errorText(e) }));
      }
    },
    'motion.tryGenerate': async ([prompt]) => {
      if (typeof prompt !== 'string') throw new BridgeFailure('invalid_args', 'prompt: a string');
      if ([...prompt].length > MOTION_PROMPT_MAX) return { ok: false, reason: 'invalid' };
      if (!ctx.agentd) return { ok: false, reason: 'offline' };
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await oneLine(ctx.agentd, '/motions/try', { prompt }, TRY_IDLE_S);
      } catch (e) {
        return { ok: false, reason: e instanceof NotSentError ? 'offline' : errorText(e) };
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
      const character = isObject(request) ? motionID(request.character) : null;
      if (character === null) throw new BridgeFailure('bad_args', 'voice.importPack');
      const agentd = ctx.agentd;
      if (!agentd) return { ok: false, reason: 'offline' };
      const [path] = await picker.files({ title: i18n.t('appMain:character.importVoice'), message: i18n.t('appMain:character.importVoiceMessage'), extensions: ['endfield-voice'], multiple: false });
      if (path === undefined) return { ok: false, reason: 'cancelled' };
      try {
        const pack = await imports(ctx).tracker.run('voice', basename(path, '.endfield-voice'),
          (progress) => uploadVoicePack(agentd, path, character, progress), async () => {});
        return { ok: true, ...pack };
      } catch (e) {
        if (e instanceof VoicePackFailure) return { ok: false, reason: e.reason, ...detailField(e) };
        if (e instanceof MotionFailureError) return { ok: false, ...e.failure };
        if (e instanceof NotSentError) return { ok: false, reason: 'offline' };
        return { ok: false, reason: 'internal_error', detail: errorText(e) };
      }
    },
    'mocap.captureVideo': async ([opts], page) => {
      if (!isObject(opts) || opts.handle === undefined) {
        throw new BridgeFailure('invalid_args', '{handle, engine?, includeHands?, includeFace?, animeStyle?, maxSeconds?}');
      }
      if (typeof opts.handle !== 'string') throw new BridgeFailure('invalid_args', 'handle: string');
      const picked = page.picked.get(opts.handle);
      if (!picked || picked.purpose !== 'mocap_video') {
        return { ok: false, reason: 'invalid_handle' };
      }
      const payload: Record<string, unknown> = { video_path: picked.path };
      if (opts.engine !== undefined && !['auto', 'instant', 'gemx_fah'].includes(String(opts.engine))) {
        throw new BridgeFailure('invalid_args', 'engine: auto | instant | gemx_fah');
      }
      const flags = mocapFlags(opts);
      if (opts.maxSeconds !== undefined && (typeof opts.maxSeconds !== 'number' || !Number.isFinite(opts.maxSeconds) || opts.maxSeconds < 0.5 || opts.maxSeconds > 30)) {
        throw new BridgeFailure('invalid_args', 'maxSeconds: 0.5..30');
      }
      if (!ctx.agentd) return { ok: false, reason: 'offline' };
      if (opts.engine !== undefined) payload.engine = opts.engine;
      Object.assign(payload, flags);
      if (opts.maxSeconds !== undefined) payload.max_seconds = opts.maxSeconds;
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await oneLine(ctx.agentd, '/mocap/capture', payload, CAPTURE_IDLE_S);
      } catch (e) {
        return { ok: false, reason: e instanceof NotSentError ? 'offline' : errorText(e) };
      }
      const { status, body } = reply;
      const clip = body?.clip;
      if (status === 200 && isObject(clip)) {
        return {
          ok: true,
          id: clip.id,
          seconds: clip.length_s,
          frames: clip.frames,
          engine: clip.engine,
          hasHands: clip.has_hands,
          hasFace: clip.has_face,
          faceFrames: clip.face_frames,
          quality: clip.quality,
          timingMs: clip.timing_ms,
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
      if (!isObject(opts) || typeof opts.streamId !== 'string' || !opts.streamId || opts.streamId.length > 64) {
        throw new BridgeFailure('invalid_args', '{streamId: string, includeHands?, includeFace?, animeStyle?}');
      }
      const streamId = opts.streamId;
      const flags = mocapFlags(opts);
      if (!ctx.agentd) return { ok: false, streamId, reason: 'offline' };
      const live = ctx.mocapLive;
      if (!live) return { ok: false, streamId, reason: 'capture_unavailable' };
      if (following?.streamId !== streamId) return { ok: false, streamId, reason: 'stream_ended' };
      if (following.follow) following.follow.set(flags);
      else {
        let socket: WebSocket;
        try {
          socket = ctx.agentd.socket('/mocap/live/stream');
        } catch {
          return { ok: false, streamId, reason: 'offline' };
        }
        following.follow = new LiveFollow({ socket, frame: (part) => live.frame(streamId, part), deliver: (pose) => live.sendLivePose(pose),
          ended: () => releaseLive(streamId) }, flags);
      }
      const result = await following.follow.next();
      if (!result.ok) return { ok: false, streamId, reason: result.reason };
      const { picture, body, pose } = result;
      let preview: Uint8Array | null = null;
      if (following?.streamId === streamId && Date.now() - following.previewed >= PREVIEW_MS) {
        following.previewed = Date.now();
        preview = await live.preview(streamId).catch(() => null);  // null: the follow ended meanwhile, which the next call says
      }
      return {
        ok: true,
        streamId,
        ...(preview && { preview: Buffer.from(preview).toString('base64') }),
        dt: picture.dt,
        latencyMs: result.latencyMs,
        detected: body.detected_person === true,
        detectedFace: body.detected_face === true,
        hasHands: body.has_hands === true,
        hasFace: opts.includeFace !== false && body.detected_face === true,
        faceControls: pose && Array.isArray(pose.face) ? pose.face.length : 0,
        delivered: result.delivered,
        timingMs: isObject(body.timing_ms) ? body.timing_ms : {},
      };
    },
    'mocap.startLive': async ([opts]) => {
      if (!isObject(opts) || typeof opts.streamId !== 'string' || !opts.streamId || opts.streamId.length > 64
        || typeof opts.sourceId !== 'string' || !opts.sourceId) {
        throw new BridgeFailure('invalid_args', '{streamId, sourceId}');
      }
      if (!ctx.mocapLive) throw new BridgeFailure('not_implemented', 'mocap.startLive');
      endFollowing();
      const ticket: NonNullable<typeof following> = following = { streamId: opts.streamId, follow: null, previewed: 0 };
      ctx.mocapLive.setActive(true);
      try {
        await ctx.mocapLive.start(opts.streamId, opts.sourceId);
        return { ok: true, streamId: opts.streamId };
      } catch (e) {
        if (following === ticket) endFollowing();
        return { ok: false, streamId: opts.streamId, reason: e instanceof Error && e.message === 'permission_denied'
          ? 'permission_denied' : 'capture_unavailable' };
      }
    },
    'mocap.stopLive': async ([opts]) => {
      if (!isObject(opts) || typeof opts.streamId !== 'string' || !opts.streamId || opts.streamId.length > 64) {
        throw new BridgeFailure('invalid_args', '{streamId: non-empty string (<= 64)}');
      }
      const streamId = opts.streamId;
      if (following?.streamId === streamId) endFollowing();
      return { ok: true, streamId };
    },
  };
}

const SCAN_GONE = (): MotionFailure => ({ reason: 'scan_gone', detail: i18n.t('appMain:shared.staleScan') });
const DANCE_OFF = (): MotionFailure => ({ reason: 'plugin_off', detail: i18n.t('appMain:shared.danceOff') });

/** config.json's `plugins.dance`, the registry's default while unset: off, no `mmd.*` op asks for a file or runs motion_tool. */
export function danceOn(ctx: { config: Pick<OpsContext['config'], 'path'> }): boolean {
  const plugins = configStore.readStrict(ctx.config.path).plugins;
  return isObject(plugins) && typeof plugins.dance === 'boolean' ? plugins.dance : DEFAULT_PLUGINS.dance;
}

/** motion_tool `mmd-detail`'s detail as `mmd.detail` sends it (web `MmdDetail`). */
function mmdDetail(line: Record<string, unknown>): Record<string, unknown> {
  const d = line.detail as { id: string; source: string | null;
    face: { mapped: string[]; unmapped: string[]; blink_from_dance: boolean } | null; camera: { cuts: number[]; fov_deg: number[] } | null;
    bgm: { name: string; offset_s: number | null } | null; lanes: { bins: number; mouth: number[] | null; loudness: number[] | null } };
  return {
    id: d.id, source: d.source,
    face: d.face && { mapped: d.face.mapped, unmapped: d.face.unmapped, blinkFromDance: d.face.blink_from_dance },
    camera: d.camera && { cuts: d.camera.cuts, fovDeg: d.camera.fov_deg },
    bgm: d.bgm && { name: d.bgm.name, offsetS: d.bgm.offset_s },
    lanes: d.lanes,
  };
}

/** Where the app instance of `supportDir` unpacks its MMD scans, under its own private temp dir. */
export function mmdScanRoot(supportDir: string): string {
  return join(supportDir, 'tmp', 'mmd-scan');
}

/** Deletes every scan under `scanRoot`: at start-up none is waiting for its import, at quit none will be imported. */
export function dropMmdScans(scanRoot: string): void {
  rmSync(scanRoot, { recursive: true, force: true });
}

/** The files of the last drop on her for one page, until its op takes them by their token. */
type Dropped = WeakMap<OpsContext, { token: string; paths: string[] }>;
const droppedDances: Dropped = new WeakMap();
const droppedImports: Dropped = new WeakMap();

function handDropped(dropped: Dropped, ctx: OpsContext, paths: string[]): string {
  const token = randomUUID();
  dropped.set(ctx, { token, paths });
  return token;
}

/** The paths handed over as `token`, once; null for a token used or replaced. */
function takeDropped(dropped: Dropped, ctx: OpsContext, token: string): string[] | null {
  const held = dropped.get(ctx);
  if (held?.token !== token) return null;
  dropped.delete(ctx);
  return held.paths;
}

/** Keeps `paths` for one `mmd.scan` of the returned token; a later drop replaces them. */
export const handDroppedDance = (ctx: OpsContext, paths: string[]): string => handDropped(droppedDances, ctx, paths);

/** Keeps `paths` for one `character.import` inspection of the returned token; a later drop replaces them. */
export const handDroppedImport = (ctx: OpsContext, paths: string[]): string => handDropped(droppedImports, ctx, paths);

/** `mmd.scan` unpacks into a fresh folder under `scanRoot`; the one scan waiting for its import keeps its folder until a new
 *  scan, its import or `mmd.dropScan`. Without a support dir there is no library to scan for. */
export function mmdOps(ctx: OpsContext, picker: ImportPicker = electronPicker, scanRoot = ctx.config.supportDir ? mmdScanRoot(ctx.config.supportDir) : ''): Ops {
  let pending: { token: string; dir: string; scan: MmdScan } | null = null;
  const drop = () => {
    if (pending !== null) rmSync(pending.dir, { recursive: true, force: true });
    pending = null;
  };
  /** Counts the scans started; only the last one started may become pending. */
  let scans = 0;
  const startScan = () => {
    drop();
    return ++scans;
  };

  /** `body` on the current character while the switch is held, the sync idle and her components there. */
  async function onMmd<T>(body: (link: NonNullable<OpsContext['avatar']>, library: string, character: string) => Promise<T>): Promise<T> {
    const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
    if (!catalog) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY() });
    if (!link || !sw) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK() });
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
      if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
      try {
        const library = libraryDir(ctx);
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', ['mmd-list', '--library', library]);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return motionReply({ entries: mmdEntries(resultLine(last)) }, true);
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
    },
    /** Read-only: no switch hold, so it answers while another import runs. */
    'mmd.detail': async ([value]) => {
      const id = motionID(value);
      if (id === null) throw new BridgeFailure('bad_args', 'mmd.detail');
      if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
      try {
        const library = libraryDir(ctx);
        const character = await currentCharacter(ctx);
        if (character === null) throw new MotionFailureError({ reason: 'internal', detail: NO_LINK() });
        const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
          ['mmd-detail', '--library', library, '--character', character, `--action=${id}`]);
        if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
        return motionReply({ detail: mmdDetail(resultLine(last)) }, true);
      } catch (e) {
        return motionReply(motionFailure(e), false);
      }
    },
    /** `{folder}` asks in a panel; `{drop}` takes the files of the drop that token names, once. */
    'mmd.scan': async ([options]) => {
      const o = asObject(options) as { folder?: unknown; drop?: unknown } | null;
      const keys = o === null ? [] : Object.keys(o);
      if (o === null || keys.length !== 1 || !(typeof o.folder === 'boolean' || typeof o.drop === 'string')) {
        throw new BridgeFailure('bad_args', 'mmd.scan');
      }
      if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
      try {
        const library = ctx.library;
        if (!library) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY() });
        const missing = missingComponent(ctx);
        if (missing !== null) throw new MotionFailureError({ reason: 'internal', detail: missing });
        let paths: string[], serial: number;
        if (typeof o.drop === 'string') {
          // A token used or replaced leaves the pending scan alone: the page asks again with it when it opens again.
          const dropped = takeDropped(droppedDances, ctx, o.drop);
          if (dropped === null) return { ok: false, reason: 'cancelled' };
          serial = startScan();
          paths = dropped;
        } else {
          serial = startScan();
          paths = await picker.filesOrFolder({ title: i18n.t('appMain:character.importMmd'), message: i18n.t('appMain:character.importMmdMessage'),
            extensions: MMD_SCAN_EXTENSIONS, folder: o.folder as boolean });
          if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
        }
        if (paths.length === 0) return { ok: false, reason: 'cancelled' };
        if (!scanRoot) throw new MotionFailureError({ reason: 'internal', detail: NO_LIBRARY() });
        const token = randomUUID(), dir = join(scanRoot, token);
        mkdirSync(scanRoot, { recursive: true, mode: 0o700 });
        try {
          const { last, status, stderr } = await library.runTool('motion_tool.py', mmdScanArgs(paths, dir), undefined, quitting.signal);
          if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
          const scan = scannedMmd(last);
          if (serial !== scans) {
            rmSync(dir, { recursive: true, force: true });
            return { ok: false, reason: 'cancelled' };
          }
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
      if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
      if (pending === null || pending.token !== token) return motionReply(SCAN_GONE(), false);
      const [path] = await picker.files({ title: i18n.t('appMain:character.chooseAudio'), message: i18n.t('appMain:character.chooseAudioMessage'), extensions: BGM_EXTENSIONS, multiple: false });
      if (!danceOn(ctx)) {
        drop();
        return motionReply(DANCE_OFF(), false);
      }
      if (path === undefined) return { ok: false, reason: 'cancelled' };
      // The scan may have been replaced or dropped while the panel was open.
      if (pending === null || pending.token !== token) return motionReply(SCAN_GONE(), false);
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
        if (!danceOn(ctx)) throw new MotionFailureError(DANCE_OFF());
        ctx.mmdSync?.sync.checkIdle();
        const token = asObject(value)?.token;
        if (pending === null || token !== pending.token) throw new MotionFailureError(SCAN_GONE());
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
              if (!danceOn(ctx)) throw new MotionFailureError(DANCE_OFF());
              const body = scan.bodies[item.body]!;
              const path = <T extends { path: string }>(list: T[], index: number | null) => (index === null ? null : list[index]!.path);
              const reload = i === plan.items.length - 1 ? () => reloadAvatar(ctx, link) : async () => {};
              done.push(await imports(ctx).tracker.run('mmd', item.title, async (progress) => {
                const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py', mmdImportArgs(library, character, {
                  source: body.path, morph: path(scan.faces, plan.face), camera: path(scan.cameras, plan.camera),
                  bgm: path(scan.audio, plan.audio), bgmStartS: plan.bgmStartS, title: item.title, project: plan.project, role: body.label,
                }), progress, quitting.signal);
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
      const m = (asObject(media) ?? {}) as { bgm?: unknown; bgmStartS?: unknown };
      if (action === null || (m.bgm !== 'pick' && m.bgm !== 'none')
        || !(m.bgmStartS === null || (typeof m.bgmStartS === 'number' && Number.isFinite(m.bgmStartS)))) {
        throw new BridgeFailure('bad_args', 'mmd.setMedia');
      }
      if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
      const bgmStartS = m.bgmStartS as number | null;
      try {
        return await onMmd(async (link, library, character) => {
          const bgm = m.bgm === 'pick'
            ? (await picker.files({ title: i18n.t('appMain:character.chooseAudio'), message: i18n.t('appMain:character.chooseAudioMessage'), extensions: BGM_EXTENSIONS, multiple: false }))[0] ?? null
            : null;
          if (!danceOn(ctx)) return motionReply(DANCE_OFF(), false);
          if (m.bgm === 'pick' && bgm === null) return { ok: false, reason: 'cancelled' };
          const changed = await imports(ctx).tracker.run('mmd', bgm === null ? '' : motionImportTitle(bgm), async (progress) => {
            const { last, status, stderr } = await ctx.library!.runTool('motion_tool.py',
              mmdMediaArgs(library, character, action, bgm, bgmStartS), progress, quitting.signal);
            if (status !== 0) throw new MotionFailureError(toolFailure(stderr));
            return importedMotion(last);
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
