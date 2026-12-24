// `character.*` and `mmd.*`: the roster with its art, switching, packages, motions, dances and outfits; `motion.tryGenerate`
// and `mocap.*`.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, posix } from 'node:path';
import { MMD_SYNC_IDLE, type MmdScan } from '../../../../../protocol/ui-bridge/motion.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, MAX_DETAIL } from '../../common/c3.ts';
import { recordError } from '../log.ts';
import {
  type ArtKind, characterEntry, type CharacterGender, characterGender, decodePlaylist, importCounts, importedMotions, mmdEntries, type MotionFailure,
  MotionFailureError, motionID, motionTitle, playlistArg, resultLine, toolFailure,
} from '../../common/character.ts';
import { type ImportProgress, ImportTracker } from '../../common/import-state.ts';
import { isObject } from '../../common/json.ts';
import { MmdSync, mmdSyncArgs, mmdSyncResult } from '../../common/mmd-sync.ts';
import type { PageSession } from '../../common/page.ts';
import { WEAPON } from '../../common/placement.ts';
import { DEFAULT_PLUGINS } from '../../common/plugins.ts';
import {
  BGM_EXTENSIONS, CHARACTER_DROP_EXTENSIONS, extensionOf, type HeldFile, heldPackage, IMPORT_EXTENSIONS, importedMotion, inspectedFile, MMD_SCAN_EXTENSIONS, mmdPlanArg,
  motionImportTitle, scannedMmd,
} from '../../common/imports.ts';
import { PushSource, silentSource } from '../../common/push.ts';
import { storedModSettings, withModSettings } from '../../common/looks.ts';
import { sleep } from '../../common/sleep.ts';
import type { CharacterHold } from '../../common/switch.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import { NotSentError } from '../agentd/client.ts';
import { readState, saveLastAppearance } from '../placement/store.ts';
import { fileFilter, filesOrFolderProperties } from '../platform/index.ts';
import { lastAppearance } from '../renderer/looks.ts';
import { LiveFollow } from '../stream/follow.ts';
import { type CatalogEntry, loadCatalogCharacter, readCatalogDocument, readCatalogEntry, readEntryJson } from '../catalog.ts';
import type { CharacterPackage } from '../character-package.ts';
import { type AvatarHost, LIBRARY, libraryMotion, MOTION_EDITS } from './avatar.ts';
import type { OpsContext, PageOps, ToolResult } from './context.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { ImportedMotion, MmdDetail, MotionFileResult, PackageCleanup } from '../../../../../web/src/bridge/protocol.ts';
import { watch } from './events.ts';
import { holdingMotions, idleCharacter, reloadAvatar } from './holding.ts';
import { configStore } from '../config-store.ts';
import { readJson, writeJson } from '../files.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError, CATALOG_CHANGED } from '../../../../../protocol/ui-bridge/shell.mts';

type Json = Record<string, unknown>;

/** Between two pictures of the followed window for the page. */
const PREVIEW_MS = 100;
const NOT_LINKED = () => i18n.t('appMain:shared.notLinked');
const NO_LIBRARY = () => i18n.t('appMain:character.noLibrary');
const NO_LIBRARY_DIR = () => i18n.t('appMain:shared.noLibraryDir');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');
const BUSY = () => i18n.t('appMain:shared.switchingOrImporting');
const STALE_CHECK = () => i18n.t('appMain:shared.staleScan');
const CATALOG_SYNC_UNCONFIRMED = 'catalog_sync_unconfirmed';
const CLEANUP_PATH = '/memory?scope=uninstalled_character';
const CLEANUP_INTENT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CLEANUP_STAGES: readonly unknown[] = ['facts', 'state', 'complete', 'superseded'];

const fail = (reason: string, detail = '') => new MotionFailureError({ reason, detail });
/** A `{ok: false}` reply whose reason is a finished sentence (BridgeFailure's `failed`). */
const refusal = (detail: string): { ok: false; reason: string; detail?: string } => ({ ok: false, reason: 'failed', detail });
const EXPORT_KINDS = ['outfit', 'motion', 'dance', 'music'];
const CANCELLED = { ok: false, reason: 'cancelled' } as const;
const scanGone = () => fail('scan_gone', STALE_CHECK());

/** character_tool's own failure: a code of protocol/errors/README.md. */
class PackageToolError extends MotionFailureError {}

/** character_tool's last stderr line `<code>[: <detail>]`, else `internal_error` with the end of its stderr. */
function packageToolFailure(stderr: string): MotionFailure {
  const text = stderr.replace(/\r\n/g, '\n').trim();
  const m = /^([a-z][a-z0-9_]*)(?:: (.+))?$/.exec(text.split('\n').at(-1)!);
  return m ? { reason: m[1]!, detail: detailOf(m[2]) ?? '' } : { reason: 'internal_error', detail: [...text].slice(-MAX_DETAIL).join('') };
}

/** `script`'s result line; throws its failure. */
async function run(ctx: OpsContext, script: 'motion_tool' | 'model_tool' | 'character_tool' | 'outfit_tool', args: string[],
  progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<Json> {
  const keep = keepingSwitches(ctx);
  const { last, status, stderr } = await ctx.library!.runTool(`${script}.py`, args, progress, signal);
  if (status === 0) {
    keep();
    return resultLine(last, script);
  }
  if (script === 'character_tool') throw new PackageToolError(packageToolFailure(stderr));
  throw new MotionFailureError(toolFailure(stderr));
}

/** The bytes of the files under `folder`; 0 where there is none. */
function folderBytes(folder: string): number {
  if (!existsSync(folder)) return 0;
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .reduce((n, e) => n + (e.isFile() ? statSync(join(e.parentPath, e.name), { throwIfNoEntry: false })?.size ?? 0 : 0), 0);
}

/** Beside what `character_tool.py undo` puts back: the mod settings and the look of every character before the change. */
const keptSwitches = (root: string) => join(root, '.undo', String(asObject(readDoc(root, 'current.json'))?.revision), 'switches.json');

/** Reads them; the answer keeps them for undo when the library has changed since. */
function keepingSwitches(ctx: OpsContext): () => void {
  if (!ctx.library?.catalog) return () => {};
  const root = dirname(ctx.library.catalog), before = keptSwitches(root), { mod_settings } = configStore.read(ctx.config.path) ?? {};
  const { last_appearance } = ctx.config.supportDir === null ? {} : readState(ctx.config.supportDir);
  return () => {
    const file = keptSwitches(root);
    if (file !== before && existsSync(dirname(file)) && !existsSync(file)) writeJson(file, { mod_settings, last_appearance }, ctx.log);
  };
}

/** A thrown failure as motion_tool's `{reason, detail}`. */
function motionFailure(e: unknown): MotionFailure {
  if (e instanceof MotionFailureError) return e.failure;
  if (e instanceof BridgeFailure) return { reason: e.code, detail: e.detail };
  return { reason: 'internal', detail: errorText(e) };
}

/** `body`'s reply, or its failure as `{ok: false, reason, detail}`. */
async function replying<T>(body: () => Promise<T>): Promise<T | { ok: false } & MotionFailure> {
  try {
    return await body();
  } catch (e) {
    return { ok: false, ...motionFailure(e) };
  }
}

/** A failure's fields, without an empty detail. */
const said = ({ reason, detail }: MotionFailure) => ({ reason, ...(detail !== '' && { detail }) });

function cleanupReply(body: unknown): PackageCleanup | null {
  if (!isObject(body) || typeof body.id !== 'string' || typeof body.intent !== 'string' || !CLEANUP_STAGES.includes(body.stage)) return null;
  const { id, intent, stage } = body, detail = body.detail ?? body.error;
  return { id, intent, stage: stage as PackageCleanup['stage'], ...(typeof detail === 'string' && { detail }) };
}

interface PickOptions { title: string; message: string; extensions: string[] }

/** The open panels the imports ask with; null or empty when cancelled. */
export interface ImportPicker {
  file(o: PickOptions): Promise<string | null>;
  folder(o: { title: string; message: string }): Promise<string | null>;
  /** Files and folders where one panel takes both, else what `folder` says. `fromDownloads`: the panel opens in 下载. */
  filesOrFolder(o: PickOptions & { folder: boolean; fromDownloads?: boolean }): Promise<string[]>;
  saveAs(o: { title: string; name: string; extensions: string[] }): Promise<string | null>;
}

async function openPanel(o: { title: string; message: string; extensions?: string[]; fromDownloads?: boolean },
  properties: ('openFile' | 'openDirectory' | 'multiSelections')[]): Promise<string[]> {
  const { app, BrowserWindow, dialog } = await import('electron');
  const options = { title: o.title, message: o.message, properties, filters: o.extensions && [fileFilter(o.title, o.extensions)],
    ...(o.fromDownloads && { defaultPath: app.getPath('downloads') }) };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

const electronPicker: ImportPicker = {
  file: async (o) => (await openPanel(o, ['openFile']))[0] ?? null,
  folder: async (o) => (await openPanel(o, ['openDirectory']))[0] ?? null,
  filesOrFolder: (o) => openPanel(o, filesOrFolderProperties(o.folder)),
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
export const stopTools = (): void => quitting.abort();

/** `body` with the automatic dance sync out of its way; the caller holds the switch. */
const withoutSync = <T>(ctx: OpsContext, body: () => Promise<T>): Promise<T> => ctx.mmdSync?.sync.without(body) ?? body();

/** What an edit of the current character works on; `character_changed` when she is not `expected` (null: any). */
function editable(ctx: OpsContext, expected: string | null) {
  const catalog = ctx.library?.catalog, link = ctx.avatar, sw = ctx.switcher;
  if (!catalog) throw fail('failed', NO_LIBRARY());
  if (!link || !sw) throw fail('failed', i18n.t('appMain:shared.noLink'));
  const character = idleCharacter(link, sw);
  if (expected !== null && character !== expected) throw fail('character_changed', CHANGED());
  return { library: dirname(catalog), link, sw, character };
}

/** `body` on the current character (`expected`: editable) while the switch is held and no dance is baked into her. */
async function editing<T>(ctx: OpsContext, expected: string | null,
  body: (library: string, character: string, link: AvatarHost) => Promise<T>): Promise<T> {
  const { library, link, sw } = editable(ctx, expected);
  return holdingMotions(link, sw, (character) => withoutSync(ctx, () => body(library, character, link)));
}

/** `editing` with what the panel of `choose` answers (null: cancelled). The switch is free while the panel is open; a character
 *  changed by then is refused. */
async function choosing<C, T>(ctx: OpsContext, expected: string | null, choose: () => Promise<C | null>,
  body: (chosen: C, library: string, character: string, link: AvatarHost) => Promise<T>): Promise<T | typeof CANCELLED> {
  const { character } = editable(ctx, expected), chosen = await choose();
  return chosen === null ? CANCELLED : editing(ctx, character, (...on) => body(chosen, ...on));
}

async function inLibrary(ctx: OpsContext, method: 'PUT' | 'DELETE', motion: string, json?: object): Promise<void> {
  const { status, body } = await ctx.agentd!.json(method, `${LIBRARY}/${encodeURIComponent(motion)}`, json);
  if (status >= 300) throw fail('internal', agentdError(status, body).code);
}

const forHer = (library: string, character: string) => ['--library', library, '--character', character];

/** The motion that `result` of an import names, switched on: one she had before may have been off when it was deleted. */
async function newMotion(ctx: OpsContext, character: string, result: Json): Promise<ImportedMotion> {
  const motion = importedMotion(result);
  await ctx.agentd?.json('PUT', MOTION_EDITS, { character_id: character, switches: { [motion.id]: true } })
    .catch((e: unknown) => ctx.log(`motion ${motion.id} not switched on: ${errorText(e)}`));
  return motion;
}

interface Take { index: number; name: string }

/** motion_tool's import of what `choose` answers (null: cancelled) into the current character (`expected`: editing): the `takes` of a
 *  file with several, all of them when it leaves them out. A take that fails leaves the others; when all do, it is the first one's
 *  failure. `conversion`: what stops it; the takes it has imported by then stay. */
export function importMotion(ctx: OpsContext, choose: () => Promise<{ source: string; bgm: string | null; takes?: Take[] | null } | null>,
  expected: string | null = null, conversion?: Conversion): Promise<MotionFileResult> {
  const signal = conversion ? AbortSignal.any([conversion.stop.signal, quitting.signal]) : quitting.signal;
  return replying(() => choosing(ctx, expected, choose, async ({ source, bgm, ...chosen }, library, character) => {
    const name = motionImportTitle(source);
    const takes = chosen.takes !== undefined ? chosen.takes
      : (await inScratch(ctx, (scratch) => run(ctx, 'model_tool', ['inspect', source, '--library', library, '--scratch', scratch], undefined, signal))).takes as Take[] | undefined;
    const parts = takes?.map((take) => ({ title: `${name} · ${take.name}`, args: [`--take=${take.index}`, `--title=${name} · ${take.name}`] })) ?? [{ title: name, args: [] }];
    const actions: ImportedMotion[] = [], failed: ({ title: string } & MotionFailure)[] = [];
    await imports(ctx).tracker.run('motion', name, async (progress) => {
      for (const [i, { title, args }] of parts.entries()) {
        if (signal.aborted) break;
        try {
          actions.push(await newMotion(ctx, character, await run(ctx, 'motion_tool', ['import', ...forHer(library, character), '--source', source,
            ...(bgm === null ? [] : ['--bgm', bgm]), ...args, ...(actions.length > 0 ? ['--same-change'] : [])],
          (p) => {
            if (conversion) conversion.installing = p.stage === 'publish';
            progress({ ...p, fraction: (i + p.fraction) / parts.length });
          }, signal)));
        } catch (e) {
          if (!signal.aborted) failed.push({ title, ...motionFailure(e) });
        }
      }
      if (actions.length === 0) throw signal.aborted ? fail('cancelled') : fail(failed[0]!.reason, failed[0]!.detail);
    }, () => reloadAvatar(ctx));
    return { ok: true as const, actions, failed };
  }));
}

/** agentd's import of her library motion `motion` into the current character `expected`; `title` names it while it runs. */
function addHerMotion(ctx: OpsContext, expected: string, motion: string, title: string): Promise<OpAnswer<'character.addHerMotion'>> {
  return replying(() => editing(ctx, expected, async (_library, character) => {
    const action = await imports(ctx).tracker.run('motion', title, async () => {
      const { status, body } = await ctx.agentd!.json('POST', `${LIBRARY}/${encodeURIComponent(motion)}/table`);
      if (status === 200) return newMotion(ctx, character, body!);
      throw fail(typeof body?.error === 'string' ? body.error : `http_${status}`, typeof body?.detail === 'string' ? body.detail : '');
    }, () => reloadAvatar(ctx));
    return { ok: true as const, action };
  }));
}

/** `work` of outfit_tool; every failure is a BridgeFailure with its reason. */
async function onOutfit<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    const { reason, detail } = motionFailure(e);
    throw new BridgeFailure(reason, detail);
  }
}

/** `reload`: after an import that changed her package. */
async function outfitFrom(ctx: OpsContext, library: string, character: string, source: string, more: string[], reload: () => Promise<void>): Promise<OpAnswer<'character.outfitFolder'>> {
  const name = basename(source);
  let made = false;
  const line = await imports(ctx).tracker.run('outfit', name, async (progress) => {
    try {
      const result = await run(ctx, 'outfit_tool', ['import', ...forHer(library, character), '--source', source, ...more], progress, quitting.signal);
      made = result.made === true;
      return result;
    } catch (e) {
      // outfit_tool does not say which folder failed.
      const { reason, detail } = motionFailure(e);
      throw fail(reason, `${name}: ${detail}`);
    }
  }, () => (made ? reload() : Promise.resolve()));
  const appearance = line.appearance as { id: string; name: string };
  return { ok: true, appearance: { id: appearance.id, name: appearance.name }, warnings: (line.warnings ?? []) as string[] };
}

/** outfit_tool's import of the mod folder `choose` answers (null: cancelled) into the current character (`expected`: editing). */
function importOutfit(ctx: OpsContext, choose: () => Promise<string | null>, expected: string, more: string[] = []): Promise<OpAnswer<'character.outfitFolder'>> {
  return onOutfit(choosing(ctx, expected, choose, (source, library, character) =>
    outfitFrom(ctx, library, character, source, more, () => reloadAvatar(ctx))));
}

/** agentd's character (`GET /state`); while agentd does not answer, the switch's current one. Null for none. */
async function currentCharacter(ctx: OpsContext): Promise<string | null> {
  const read = await agentdCharacter(ctx);
  return read !== undefined ? read : ctx.switcher?.current ?? null;
}

/** agentd's `GET /state` character, null without one; undefined when it cannot be read. */
async function agentdCharacter(ctx: OpsContext): Promise<string | null | undefined> {
  const reply = await ctx.agentd?.json('GET', '/state').catch(() => null);
  return reply?.status === 200 ? reply.body?.character as string | null : undefined;
}

/** The current character `expected`. */
async function expectCurrent(ctx: OpsContext, expected: string): Promise<string> {
  const character = await currentCharacter(ctx);
  if (character === null) throw new BridgeFailure('failed', NOT_LINKED());
  if (character !== expected) throw new BridgeFailure('character_changed', CHANGED());
  return character;
}

/** The directory of the library's `current.json`, which the tools take as `--library`. */
function libraryDir(ctx: OpsContext): string {
  if (!ctx.library?.catalog) throw fail('failed', NO_LIBRARY_DIR());
  return dirname(ctx.library.catalog);
}

/** A library file's JSON: undefined without the file, null when it cannot be read. */
function readDoc(...parts: string[]): unknown {
  const file = join(...parts);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The appearances and weapon the renderer reported of `id`; nothing while it shows another character. `outfits`: her outfit
 *  imports.json. */
function looksOf(ctx: OpsContext, root: string, id: string, pkg: CharacterPackage, outfits: unknown): Json {
  const avatar = ctx.avatar;
  if (!avatar || avatar.currentCharacter !== id) return {};
  const worn = avatar.currentAppearance;
  const layers = avatar.layers.filter((l) => l.appearances === undefined || (worn !== null && l.appearances.includes(worn)))
    .map((l) => ({ id: l.id, name: l.name, visible: !avatar.hiddenLayers.includes(l.id) }));
  const thumbs = ctx.lookThumbs?.urls({ character: id, package: pkg.path, overlay: pkg.overlayDir, looks: avatar.appearances.map((a) => ({ id: a.id, kind: a.kind })) }) ?? {};
  const records = outfitRecords(outfits), imported = importTimes(records);
  const missing = avatar.appearances.length === 0 ? [] : records.filter((r) => !avatar.appearances.some((a) => a.id === r.appearance));
  const appearances = avatar.appearances.map((a) => ({ id: a.id, name: a.name, desc: a.desc ?? '', ...(a.kind && { kind: a.kind }),
    ...(a.kind === 'imported' && { warnings: importWarnings(pkg, a.id) }), ...(thumbs[a.id] && { thumb: thumbs[a.id] }),
    ...(a.kind === 'imported' && imported.has(a.id) && { importedAt: imported.get(a.id) }) }));
  // outfit_tool source_dir.
  const folder = (appearance: string) => existsSync(join(root, 'user', id, 'imports', 'outfit', appearance.replace(/^mod_/, '')));
  return { appearances, ...(avatar.layers.some((l) => l.id === WEAPON) && { weaponShown: !avatar.hiddenLayers.includes(WEAPON) }),
    ...(missing.length > 0 && { missingOutfits: missing.map((r) => ({ id: r.appearance, name: r.name, folder: folder(r.appearance) })) }) };
}

interface OutfitRecord { appearance: string; name: string; created_at: string }

/** The live imports of outfit_tool's imports.json. */
const outfitRecords = (outfits: unknown): OutfitRecord[] =>
  (isObject(outfits) && Array.isArray(outfits.imports) ? outfits.imports : [])
    .filter((r): r is Json => isObject(r) && r.removed_at == null && motionID(r.appearance) !== null) as unknown as OutfitRecord[];

const importTimes = (records: OutfitRecord[]) =>
  new Map(records.map((r) => [r.appearance, Date.parse(r.created_at)] as const).filter(([, at]) => !Number.isNaN(at)));

/** `warnings` of import_outfit's report on appearance `id`; none when it cannot be read. */
function importWarnings(pkg: CharacterPackage, id: string): string[] {
  try {
    return (readEntryJson(pkg, `provenance/outfit-${id}.json`).warnings ?? []) as string[];
  } catch {
    return [];
  }
}

const fileOf = (ref: unknown) => (isObject(ref) && typeof ref.file === 'string' ? ref.file : null);
const componentsOf = (definition: Json): Json => asObject(definition.components) ?? {};

/** The entry of `kind` art in `pkg`; null when it has none. */
function artEntry(pkg: CharacterPackage, definition: Json, kind: ArtKind): string | null {
  const file = fileOf(asObject(componentsOf(definition).ui)?.[kind]);
  return file !== null && pkg.has(file) ? file : null;
}

/** character_library.py `_place` writes the package file once, at install; undefined when unreadable. */
function installedAt(root: string, entry: CatalogEntry): number | undefined {
  const st = statSync(join(root, ...entry.package.split('/')), { throwIfNoEntry: false });
  return st && Math.floor(st.mtimeMs);
}

function genderOf(pkg: CharacterPackage, definition: Json): CharacterGender | undefined {
  const file = fileOf(componentsOf(definition).game_data);
  try {
    return file !== null && pkg.has(file) ? characterGender(readEntryJson(pkg, file)) : undefined;
  } catch {
    return undefined;
  }
}

/** The gender of `id` in the library `catalog` names; none for an unknown id or a package that cannot be read. */
export function catalogGender(catalog: string, id: string): CharacterGender | undefined {
  try {
    const character = loadCatalogCharacter(catalog, id);
    return character === null ? undefined : genderOf(character.package, character.json);
  } catch {
    return undefined;
  }
}

/** Her live outfit and motion imports; undefined when a record cannot be read. */
function importsOf(pkg: CharacterPackage, outfits: unknown, motions: unknown, dances: unknown) {
  // An MMD dance's action is mmd_<identity>, its report provenance/vmd-<identity>.json (import_vmd.py).
  const baked = (action: string) => action.startsWith('mmd_') && pkg.has(`provenance/vmd-${action.slice('mmd_'.length)}.json`);
  try {
    return importCounts(outfits, motions, dances, baked) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The bytes behind `characters/<id>/<kind>.png`; null for an unknown id or a missing or refused entry. */
export function characterArt(catalog: string, id: string, kind: ArtKind): Buffer | null {
  try {
    const character = loadCatalogCharacter(catalog, id);
    const entry = character && artEntry(character.package, character.json, kind);
    return entry ? character!.package.read(entry) : null;
  } catch {
    return null;
  }
}

/** The presentation document of `id` in the package's native bundle; null without one. */
function presentationOf(pkg: CharacterPackage, def: Json, id: string): Json | null {
  const bundleFile = fileOf(asObject(componentsOf(def).render)?.native_bundle);
  if (bundleFile === null) return null;
  const roles = readEntryJson(pkg, bundleFile).characters;
  const packRef = fileOf((Array.isArray(roles) ? roles : []).find((c: unknown) => isObject(c) && c.id === id)?.presentation);
  return packRef === null ? null : readEntryJson(pkg, posix.join(posix.dirname(bundleFile), packRef));
}

/** Whether `section` of the presentation document lists the data file `<section>/<name>`. */
function listsData(presentation: Json | null, section: string, name: string): boolean {
  const data = asObject(presentation?.[section])?.data;
  return Array.isArray(data) && data.some((d: unknown) => fileOf(d) === `${section}/${name}`);
}

/** The infix of an emotion pose's name (`data_facialmorph_emotion_happym`); the other poses are mouth shapes and gaze. */
const EMOTION = '_emotion_';

/** The emotion poses her face can show, as `{id: pose name, name: its emotion key}`; none for a package without them. */
function packageExpressions(catalog: string, id: string): { id: string; name: string }[] {
  const character = loadCatalogCharacter(catalog, id);
  if (character === null || !listsData(presentationOf(character.package, character.json, id), 'animation', 'expression-availability.json')) return [];
  const { poses } = readEntryJson(character.package, 'animation/expression-availability.json') as { poses?: { name: string; adaptable: boolean }[] };
  return (poses ?? []).filter((p) => p.adaptable && p.name.includes(EMOTION))
    .map(({ name }) => ({ id: name, name: name.slice(name.indexOf(EMOTION) + EMOTION.length) }));
}

/** Seconds agentd may send nothing while it makes a clip from a prompt: the service's cold start (up to 200 s), the generate (up
 *  to 30 s) and the retarget. */
const TRY_IDLE_S = 300;
/** The same for a clip from a video: the cold start (up to 200 s) and the analysis (up to 120 s). */
const CAPTURE_IDLE_S = 360;

/** `key` of agentd's one-line answer to `path`, or why there is none; `invalid`: the reason of a 400. */
async function make(ctx: OpsContext, path: string, body: Json, key: string, idle: number, invalid?: string):
  Promise<{ made: Json } | { ok: false; reason: string }> {
  if (!ctx.agentd) return { ok: false, reason: 'offline' };
  try {
    let answer: Json | null = null;
    // `ndjson` is the request that takes its own idle timeout.
    const reply = await ctx.agentd.ndjson(path, body, (line) => { answer = line; }, idle);
    if (reply.status !== 200) answer = reply.body;
    const made = (answer as Json | null)?.[key], error = (answer as Json | null)?.error;
    if (reply.status === 200 && isObject(made)) return { made };
    return { ok: false, reason: reply.status === 400 && invalid ? invalid : typeof error === 'string' ? error : `HTTP ${reply.status}` };
  } catch (e) {
    return { ok: false, reason: e instanceof NotSentError ? 'offline' : errorText(e) };
  }
}

/** One package found by `character_tool check`; web/src/bridge/character.ts says what its fields mean. */
type PackageCandidate = { index: number; source: string; file: string } & ({ id: string; name: string; incomingVersion: string;
  installedVersion: string | null; relation: 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content' | 'damaged';
  installedImports: { outfits: number; motions: number }; outfitsLeft: { id: string; name: string }[]; ownModel: boolean } | { error: string });

function checkedPackages(rows: Json[]): PackageCandidate[] {
  return rows.map((row, index) => {
    const at = { index, source: row.source as string, file: basename(row.source as string) };
    return ('error' in row ? { ...at, error: row.error }
      : { ...at, id: row.id, name: row.name, incomingVersion: row.incoming_version, installedVersion: row.installed_version, relation: row.relation,
        installedImports: row.installed_imports, outfitsLeft: row.outfits_left, ownModel: row.own_model }) as PackageCandidate;
  });
}

/** What character_tool install's result says of the replaced package's imports it could not carry over. */
function lostIn(line: Json): { notCarriedOver?: string[]; notKept?: string[] } {
  const { not_carried_over: names, not_kept: gone } = line as { not_carried_over?: string[]; not_kept?: string[] };
  return { ...(names?.length ? { notCarriedOver: names } : {}), ...(gone?.length ? { notKept: gone } : {}) };
}

/** Where the app instance of `supportDir` keeps the files of its running inspections and conversions. */
const modelScratch = (supportDir: string) => join(supportDir, 'tmp', 'model-import');

/** By scratch directory, the deletion of what a run the app did not end itself left there; once per launch. */
const cleaned = new Map<string, Promise<void>>();

async function cleanScratch(ctx: OpsContext, scratch: string): Promise<void> {
  if (!ctx.library || !existsSync(scratch) || readdirSync(scratch).length === 0) return;
  const { status, stderr } = await ctx.library.runTool('model_tool.py', ['clean', '--scratch', scratch], undefined, quitting.signal);
  if (status !== 0) ctx.log(`model import files not deleted: ${stderr.trim()}`);
}

function scratchCleaned(ctx: OpsContext, supportDir: string): Promise<void> {
  const scratch = modelScratch(supportDir);
  if (!cleaned.has(scratch)) {
    cleaned.set(scratch, cleanScratch(ctx, scratch).catch((e: unknown) => ctx.log(`model import files not deleted: ${errorText(e)}`)));
  }
  return cleaned.get(scratch)!;
}

/** `body` with a directory of its own for the tools' files, deleted after it; its name is one `model_tool.py clean` deletes. */
async function inScratch<T>(ctx: OpsContext, body: (scratch: string) => Promise<T>): Promise<T> {
  const { supportDir } = ctx.config;
  if (supportDir === null) throw fail('failed', i18n.t('appMain:shared.noSupportDir'));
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

/** The picture bytes one inspection sends the page, eight of the largest a tool writes. */
const PICTURE_BUDGET = 64 * 1024 * 1024;

/** One inspection's reader of the tools' pictures as data URLs, for the page reads no local file; null without a picture, and
 *  from the one on that passes the budget. */
function pictures(): (path: unknown) => string | null {
  let left = PICTURE_BUDGET;
  return (path) => {
    if (typeof path !== 'string' || left < 0) return null;
    left -= statSync(path).size;
    return left < 0 ? null
      : `data:image/${extname(path) === '.jpg' ? 'jpeg' : extname(path).slice(1)};base64,${readFileSync(path).toString('base64')}`;
  };
}

/** What the library keeps of the model the installed character `id` was made from. */
function keptModel(library: string, id: string): { path: string; member: string; name: string; base: string } {
  const dir = join(library, 'user', id, 'imports', 'model');
  try {
    const { member, name, base } = JSON.parse(readFileSync(join(dir, 'imports.json'), 'utf8')) as
      { member: string; name: string; base: { id: string } };
    return { path: join(dir, 'source.zip'), member, name, base: base.id };
  } catch {
    throw fail('unsupported_model:no_source', id);
  }
}

interface ShellMmdSyncOptions {
  /** config.json `character_catalog`. */
  catalog: string;
  runTool(script: string, args: string[], progress: (p: ImportProgress) => void, signal: AbortSignal): Promise<ToolResult>;
  reload(signal: AbortSignal): Promise<void>;
  current(): string | null;
  log(line: string): void;
}

/** What a dance sync of `character` reads: the dance list, her package, and her overlay, whose mtime every publication moves. */
function danceStamp(catalog: string, character: string): string {
  const { root, entries } = readCatalogDocument(catalog), entry = entries.find((e) => e.id === character);
  const list = join(root, 'mmd-library', 'index.json');
  return [entry?.package, entry && statSync(join(root, 'user', character, entry.version), { throwIfNoEntry: false })?.mtimeMs,
    existsSync(list) && createHash('sha256').update(readFileSync(list)).digest('hex')].join(' ');
}

/** The sync index.ts follows the switch's current character with, and the source of `mmd.onSync`. */
export function shellMmdSync(o: ShellMmdSyncOptions): { sync: MmdSync; events: PushSource } {
  const events = new PushSource('sync');
  /** character → danceStamp after her last sync without a failure. */
  const synced = join(dirname(o.catalog), 'mmd-library', 'synced.json');
  const stamps = () => readJson(synced, asObject, o.log) ?? {};
  const sync = new MmdSync({
    run: async (character, progress, signal) => {
      if (stamps()[character] === danceStamp(o.catalog, character)) {
        return { character, version: '', baked: [], music: [], removed: [], failed: [] };
      }
      const { last, status, stderr } = await o.runTool('motion_tool.py', mmdSyncArgs(dirname(o.catalog), character), progress, signal);
      if (status === 0) {
        const result = mmdSyncResult(last);
        if (result.failed.length === 0) writeJson(synced, { ...stamps(), [character]: danceStamp(o.catalog, character) }, o.log);
        return result;
      }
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

/** Ends every live follow at once: no picture is taken and no pose reaches her after this. */
export function endLiveFollows(): void {
  for (const end of liveFollowEnds) end();
}

/** An inspected file; `bgm`: the music file a motion was given. */
interface InspectedFile { path: string; held: HeldFile; bgm?: string | undefined }

const holds = ({ held }: InspectedFile, kind: unknown) => kind === held.kind || held.also.some((k) => k === kind);

/** A model's conversion under way; once `installing` it cannot be cancelled. */
interface Conversion { task: string; stop: AbortController; installing: boolean; ended: Promise<void> }

export function characterOps(ctx: OpsContext, picker: ImportPicker = electronPicker): PageOps {
  /** The live follow at hand; its stream opens with the page's first mocap.pushFrame. */
  let following: { streamId: string; follow: LiveFollow | null; previewed: number } | null = null;

  /** Gives up the screen and her pose. */
  function releaseLive(streamId: string): void {
    ctx.mocapLive.stop(streamId);
    ctx.mocapLive.sendLivePose({ active: false });
    ctx.mocapLive.setActive(false);
  }

  function endFollowing(reason = 'stream_ended'): void {
    const last = following;
    following = null;
    if (last?.follow) last.follow.end(reason);
    else if (last) releaseLive(last.streamId);
  }
  liveFollowEnds.add(() => endFollowing('capture_unavailable'));

  /** The packages of an inspection, until their install or the next inspection. */
  let checked: { token: string; candidates: PackageCandidate[] } | null = null;
  /** The files of the last `character.import` inspection, until the next; `rebuild`: the installed character they are the kept source of. */
  let inspected: { task: string; files: InspectedFile[]; packages: PackageCandidate[]; rebuild: { id: string; name: string } | null } | null = null;
  let inspecting: AbortController | null = null;
  let converting: Conversion | null = null;
  /** The damaged characters of the page's last roster and their package files. */
  let damaged = new Map<string, string>();
  /** The scan of the catalog at `revision`; dropped when it fails or the roster changes. */
  let scanned: { revision: number; damage: Promise<Map<string, string>> } | null = null;

  async function scanDamage(catalog: string): Promise<Map<string, string>> {
    const rows = await run(ctx, 'character_tool', ['damage', '--library', dirname(catalog)]) as unknown as { id: string; package: string }[];
    return new Map(rows.map((row) => [row.id, row.package]));
  }

  /** `scanDamage` once per catalog revision; a failed scan runs again at the next read. */
  function revisionDamage(catalog: string, revision: number): Promise<Map<string, string>> {
    if (scanned?.revision === revision) return scanned.damage;
    const entry = scanned = { revision, damage: scanDamage(catalog) };
    entry.damage.catch(() => { if (scanned === entry) scanned = null; });
    return entry.damage;
  }

  function rosterChanged(): void {
    scanned = null;
    ctx.library!.rosterChanged();
    ctx.preview?.packagesChanged();
  }

  /** The page's roster is not the disk's: its next read scans again, as a package can be repaired or break at one revision. */
  function catalogChanged() {
    scanned = null;
    return { ok: false, reason: CATALOG_CHANGED } as const;
  }

  /** `body` on `expected` while the switch is held; then the renderer restarts, unless `reload` is false. */
  function edit<T extends object>(expected: string, body: (character: string[]) => Promise<T>, reload = true) {
    const hold = ctx.switcher?.hold();
    return replying(async () => {
      const library = libraryDir(ctx);
      if (!hold) throw fail('busy', BUSY());
      // Read while held, so no switch can start between the read and the tool.
      const character = await expectCurrent(ctx, expected);
      return withoutSync(ctx, async () => {
        const result = await body(forHer(library, character));
        if (reload && ctx.avatar) await reloadAvatar(ctx);
        return { ...result, ok: true as const };
      });
    }).finally(() => hold?.release());
  }

  /** Agentd finishes only the cleanup recorded by this removal, even if a retry outlives the package. */
  async function forgetCharacter(id: string, intent: string): Promise<PackageCleanup> {
    let detail: string = i18n.t('appMain:character.cleanupUnconfirmed');
    try {
      const reply = await ctx.agentd!.json('DELETE', `${CLEANUP_PATH}&character=${id}&intent=${intent}`);
      const cleanup = cleanupReply(reply.body);
      if (cleanup?.id === id && cleanup.intent === intent) return cleanup;
      detail = `HTTP ${reply.status}`;
    } catch { /* The request may have completed before the reply was lost. */ }
    return { id, intent, stage: 'unknown', detail };
  }

  async function recoverUninstallCleanups() {
    const reply = await ctx.agentd?.json('DELETE', CLEANUP_PATH).catch(() => null);
    if (reply?.status !== 200 || !Array.isArray(reply.body?.cleanups)) return refusal(i18n.t('appMain:character.cleanupUnconfirmed'));
    return { ok: true, cleanups: reply.body.cleanups.map(cleanupReply).filter((c) => c !== null) };
  }

  /** A package not imported: a log line and an `import_failed` record. */
  function importFailed(source: string, failure: MotionFailure): void {
    const { reason, detail } = said(failure);
    ctx.log(`character import ${source} failed: ${reason}${detail === undefined ? '' : `: ${detail}`}`);
    if (ctx.config.supportDir !== null) {
      recordError(ctx.config.supportDir, { component: 'shell', code: 'import_failed', message: reason, ...(detail !== undefined && { detail }) });
    }
  }

  /** The library has new packages: the roster and the preview read them, and she loads again when what she shows was replaced. */
  async function published(o: { installed: number; replaced: string[]; repaired: string[]; unconfirmed: boolean }): Promise<void> {
    rosterChanged();
    if (o.installed === 0) return;
    ctx.mmdSync?.sync.replaced(o.replaced);
    // A generic child restart resolves the refreshed roster's default again.
    if (o.unconfirmed) return;
    const current = await currentCharacter(ctx), { supervisor } = ctx;
    // A renderer stopped for want of a character starts on the new roster; one showing a replaced package loads it again.
    if (current === null && supervisor) {
      ctx.log('first character imported: restarting children');
      supervisor.restart();
      supervisor.restartAvatar();
      return;
    }
    if (o.repaired.length > 0 && supervisor && supervisor.state().kind !== 'running') supervisor.restart();
    if (o.repaired.length > 0 && supervisor && supervisor.avatar().kind !== 'running') supervisor.restartAvatar();
    else if (current !== null && o.replaced.includes(current) && ctx.avatar) await reloadAvatar(ctx);
  }

  type Picture = ReturnType<typeof pictures>;

  /** What the file or folder `path` holds; a tool that fails says why in `error`. */
  async function inspectFile(library: string, path: string, member: string | null, base: string | null, signal: AbortSignal,
    picture: Picture): Promise<HeldFile> {
    try {
      return await inScratch(ctx, async (scratch) => inspectedFile(await run(ctx, 'model_tool', ['inspect', path, '--library', library, '--scratch', scratch,
        ...(member === null ? [] : [`--member=${member}`]), ...(base === null ? [] : [`--character=${base}`])], undefined, signal), picture));
    } catch (e) {
      const { reason: code, detail } = motionFailure(e);
      return { kind: null, also: [], model: null, error: { code, detail } };
    }
  }

  /** character_tool check of the packages at `paths`, each with what the import window shows of it. */
  function inspectPackages(library: string, paths: string[], signal: AbortSignal, picture: Picture): Promise<PackageCandidate[]> {
    return inScratch(ctx, async (scratch) => {
      const rows = await run(ctx, 'character_tool', ['check', ...paths, '--library', library, '--scratch', scratch], undefined, signal) as unknown as Json[];
      return checkedPackages(rows).map((c) => ('error' in c ? c : { ...c, about: heldPackage(rows[c.index]!, picture) }));
    });
  }

  /** The inspection as the page gets it: the packages by candidate, every other file by its index. */
  function inspectionReply({ task, files, packages }: NonNullable<typeof inspected>): Json {
    return { ok: true, task, packages,
      files: files.flatMap(({ path, held, bgm }, index) => (held.kind === 'package' ? [] : [{ index, file: basename(path), ...held, ...(bgm && { bgm: basename(bgm) }) }])) };
  }

  /** `character.import`'s first step; `null` for a request that is none of its forms. The last one started wins. */
  async function inspectImport(library: string, request: Json, dropped: unknown, page: PageSession): Promise<Json | null> {
    const { folder, drop, rebuild, task, index, member } = request;
    let paths: string[] = [], pick: boolean | null = null, base: string | null = null, kept: ReturnType<typeof keptModel> | null = null;
    const again = typeof task === 'string' && typeof member === 'string' ? inspected : null;
    if (typeof task === 'string') {
      const file = again?.task === task ? again.files[index as number] : undefined;
      if (file === undefined) throw scanGone();
      paths = [file.path];
    } else if (typeof rebuild === 'string' && /^[a-z0-9_]+$/.test(rebuild)) {
      kept = keptModel(library, rebuild);
      paths = [kept.path];
      base = kept.base;
    } else if (typeof drop === 'string') paths = takeDropped(droppedImports, ctx, drop) ?? [];
    else if (Array.isArray(dropped)) paths = dropped.filter((path): path is string => typeof path === 'string' && path !== '');
    else if (typeof folder === 'boolean') pick = folder;
    else return null;
    if (pick === null && paths.length === 0) throw fail('cancelled');
    // The request is the last one started from here on, also while its panel is open.
    inspecting?.abort();
    const stop = inspecting = new AbortController(), signal = AbortSignal.any([stop.signal, quitting.signal]);
    const generation = page.generation;
    if (pick !== null) {
      const title = i18n.t('appMain:character.importFiles');
      // The first-run guide adds characters only, most often a package just downloaded.
      const guide = ctx.surface === 'onboarding';
      paths = await picker.filesOrFolder({ title, message: title, extensions: guide ? CHARACTER_DROP_EXTENSIONS : IMPORT_EXTENSIONS, folder: pick, fromDownloads: guide });
      if (signal.aborted || paths.length === 0) throw fail('cancelled');
    }
    base ??= await currentCharacter(ctx);
    const files: InspectedFile[] = [], picture = pictures();
    const isMusic = (path: string) => BGM_EXTENSIONS.includes(extensionOf(path)), music = paths.filter(isMusic);
    for (const path of [...paths.filter((p) => !isMusic(p)), ...music]) {
      // One song beside one motion is its music; beside dance files it is theirs.
      const motions = files.filter((f) => holds(f, 'motion'));
      if (music.length === 1 && path === music[0] && motions.length === 1 && files.every((f) => f.held.kind !== 'dance')) {
        motions[0]!.bgm = path;
        continue;
      }
      files.push({ path, held: await inspectFile(library, path, kept?.member ?? (again ? member as string : null), base, signal, picture) });
      if (signal.aborted) throw fail('cancelled');
    }
    if (again) {
      again.files[index as number] = { ...files[0]!, bgm: again.files[index as number]!.bgm };
      return inspectionReply(again);
    }
    const holding = files.filter((f) => f.held.kind === 'package').map((f) => f.path);
    const packages = holding.length > 0 ? await inspectPackages(library, holding, signal, picture) : [];
    if (signal.aborted || page.generation !== generation) throw fail('cancelled');
    const made = inspected = { task: randomUUID(), files, packages, rebuild: kept && { id: rebuild as string, name: kept.name } };
    if (packages.length > 0) checked = { token: made.task, candidates: packages };
    // It ends with the page document that asked for it.
    page.subscribe(generation, 'character.import', 0, { subscribe: () => () => letGo(made.task) });
    return inspectionReply(made);
  }

  /** The music the user picks for the inspected motion `index`; its start takes it when the page keeps it. */
  async function chooseMusic(request: Json): Promise<Json> {
    const file = inspected !== null && inspected.task === request.task ? inspected.files[request.index as number] : undefined;
    if (file === undefined) throw scanGone();
    const path = await picker.file({ title: i18n.t('appMain:character.chooseBgm'), message: i18n.t('appMain:character.chooseBgmMessage'), extensions: BGM_EXTENSIONS });
    if (path === null) return CANCELLED;
    file.bgm = path;
    return { ok: true, bgm: basename(path) };
  }

  /** Drops the inspection `task` and its package check, files and pictures. */
  function letGo(task: string): void {
    if (inspected?.task === task) inspected = null;
    if (checked?.token === task) checked = null;
  }

  /** `body` as the run that `cancelImport` stops by `task`. */
  async function stoppable<T>(task: string, body: (conversion: Conversion) => Promise<T>): Promise<T> {
    if (converting !== null) throw fail('busy', BUSY());
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    converting = { task, stop: new AbortController(), installing: false, ended };
    try {
      return await body(converting);
    } finally {
      converting = null;
      end();
    }
  }

  /** Converts the model outside the switch, which a page may use meanwhile, then installs the package holding it. */
  async function importModel(library: string, conversion: Conversion, name: string, base: string,
    from: { source: string; member: string } | { rebuild: string }): Promise<Json> {
    const signal = AbortSignal.any([conversion.stop.signal, quitting.signal]);
    const rebuilt = 'rebuild' in from ? [from.rebuild] : [];
    let hold: CharacterHold | null = null, lost = {};
    try {
      const made = await imports(ctx).tracker.run('package', name, (progress) => inScratch(ctx, async (scratch) => {
        const common = ['--library', library, '--scratch', scratch, '--out', join(scratch, 'made.acchar'), `--base=${base}`];
        const model = await run(ctx, 'model_tool', 'rebuild' in from ? ['rebuild', from.rebuild, ...common]
          : ['build', from.source, ...common, `--member=${from.member}`, `--name=${name}`],
        (p) => progress({ ...p, fraction: p.fraction * 0.95 }), signal).catch(async (e: unknown) => {
          if (!signal.aborted) throw e;
          // Ended without a signal to its handler, the tool deleted nothing.
          if (ctx.platform === 'windows') await cleanScratch(ctx, scratch);
          throw fail('cancelled');
        });
        while (ctx.switcher && !signal.aborted && (hold = ctx.switcher.hold()) === null) await sleep(100, signal);
        if (signal.aborted) throw fail('cancelled');
        conversion.installing = true;
        progress({ stage: 'publish', fraction: 0.95 });
        try {
          lost = lostIn(await run(ctx, 'character_tool', ['install', model.package as string, '--library', library, '--model', model.model as string,
            ...(rebuilt.length > 0 ? ['--replace'] : [])], (p) => progress({ stage: 'publish', fraction: 0.95 + 0.05 * p.fraction }), quitting.signal));
        } catch (e) {
          if (motionFailure(e).reason === CATALOG_SYNC_UNCONFIRMED) rosterChanged();
          throw e;
        }
        return model;
      }), () => published({ installed: 1, replaced: rebuilt, repaired: [], unconfirmed: false }));
      return { ok: true, id: made.character, name: made.name, leftOut: made.left_out, ...lost };
    } catch (e) {
      const failure = motionFailure(e);
      if (failure.reason !== 'cancelled' && failure.reason !== 'busy') importFailed('rebuild' in from ? from.rebuild : from.source, failure);
      throw e;
    } finally {
      (hold as CharacterHold | null)?.release();
    }
  }

  /** `character.import`'s second step: `items` of the inspected packages, or the file `index` (dances: the files `indices`) as one
   *  of the kinds it holds. */
  async function startImport(catalog: string, request: Json): Promise<unknown> {
    if (inspected === null || inspected.task !== request.task) throw scanGone();
    const { task, files, rebuild } = inspected;
    if (Array.isArray(request.items)) {
      const reply = await installPackages(catalog, task, new Map((request.items as { index: number; replace: boolean }[]).map((i) => [i.index, i.replace === true])));
      // An inspection of packages alone has nothing left to import once its check is used.
      if (checked?.token !== task && files.every((f) => f.held.kind === 'package')) letGo(task);
      return reply;
    }
    const kind = request.as;
    const chosen = (kind !== 'dance' ? [request.index] : Array.isArray(request.indices) ? request.indices : []).map((i) => files[i as number]);
    const known = chosen.filter((f) => f !== undefined && holds(f, kind)) as typeof files;
    const [file] = known;
    if (file === undefined || known.length !== chosen.length) return null;
    const { character } = request;
    if ((kind === 'motion' || kind === 'outfit') && typeof character !== 'string') return null;
    switch (kind) {
      case 'motion': {
        const ticked = request.takes, takes = file.held.takes?.filter((take) => Array.isArray(ticked) && ticked.includes(take.index));
        if (takes?.length === 0) return null;
        return stoppable(task, (conversion) => importMotion(ctx,
          async () => ({ source: file.path, bgm: (request.music === true && file.bgm) || null, takes: takes ?? null }), character as string, conversion));
      }
      // The dance page's mmd.scan takes the files together, as those of a drop.
      case 'dance': return { ok: true, drop: handDroppedDance(ctx, known.map((f) => f.path)) };
      case 'outfit': return importOutfit(ctx, async () => file.path, character as string);
      case 'model': {
        const name = rebuild?.name ?? motionTitle(request.name), base = motionID(request.base);
        if (name === null || base === null) return null;
        return stoppable(task, (conversion) => importModel(dirname(catalog), conversion, name, base,
          rebuild ? { rebuild: rebuild.id } : { source: file.path, member: file.held.model!.member as string }));
      }
      default: return null;
    }
  }

  /** Stops the import `task` and answers once its processes and files are gone; false once it installs, or when none runs. */
  async function cancelImport(task: string): Promise<{ ok: boolean }> {
    if (converting === null || converting.task !== task || converting.installing) return { ok: false };
    const { stop, ended } = converting;
    stop.abort();
    await ended;
    letGo(task);
    return { ok: true };
  }

  /** Whether the installed packages the candidates `todo` replace, and the packages replacing them, are still those their check
   *  showed the cost of replacing. */
  async function sameInstalled(library: string, todo: PackageCandidate[]): Promise<boolean> {
    const replacing = todo.filter((c) => !('error' in c) && c.relation !== 'new');
    if (replacing.length === 0) return true;
    const now = checkedPackages(await run(ctx, 'character_tool', ['check', ...replacing.map((c) => c.source), '--library', library],
      undefined, quitting.signal) as unknown as Json[]);
    const shown = (c: PackageCandidate | undefined) => (c === undefined || 'error' in c ? null
      : JSON.stringify([c.id, c.name, c.incomingVersion, c.relation, c.installedVersion, c.ownModel, c.installedImports.outfits,
        c.installedImports.motions]));
    const left = (c: PackageCandidate) => ('error' in c ? [] : c.outfitsLeft.map((o) => o.id));
    return replacing.every((c) => {
      const n = now.find((x) => x.source === c.source);
      // The user may have chosen the folder of one the check named.
      return n !== undefined && shown(n) === shown(c) && left(n).every((id) => left(c).includes(id));
    });
  }

  /** `asked`: whether to replace an installed package, by the chosen candidates' index. */
  async function installPackages(catalog: string, token: string, asked: ReadonlyMap<number, boolean>): Promise<unknown> {
    if (checked === null || checked.token !== token) return refusal(STALE_CHECK());
    const library = dirname(catalog), { candidates } = checked;
    // `install`, else why the candidate is skipped; null for one the check could not read.
    const plan = (c: PackageCandidate) => ('error' in c ? null : !asked.has(c.index) ? 'not_selected' : c.relation === 'same' ? 'same'
      : c.relation !== 'new' && !asked.get(c.index) ? 'not_replaced' : 'install');
    const todo = candidates.filter((c) => plan(c) === 'install');
    const hold = ctx.switcher?.hold();
    if (!hold) return refusal(BUSY());
    checked = null;
    const results: Json[] = [], replaced: string[] = [], repaired: string[] = [];
    let installed = 0, finished = false, unconfirmed = false;
    const finish = async () => {
      finished = true;
      await published({ installed, replaced, repaired, unconfirmed });
    };
    try {
      // Another window may have installed over them since; the hold keeps every other install out from here on.
      if (!(await sameInstalled(library, todo).catch(() => false))) return refusal(STALE_CHECK());
      for (const c of candidates) {
        const base = { index: c.index, source: c.source, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
        const step = plan(c);
        if ('error' in c) {
          results.push({ ...base, outcome: 'failed', reason: c.error });
          continue;
        }
        if (step !== 'install') {
          results.push({ ...base, outcome: 'skipped', reason: step });
          continue;
        }
        const i = todo.indexOf(c), replace = c.relation !== 'new', repair = c.relation === 'damaged';
        try {
          const lost = await imports(ctx).tracker.run('package', i18n.t('appMain:character.packProgress', { index: i + 1, total: todo.length, name: c.name }), async (progress) => {
            const line = await run(ctx, 'character_tool', ['install', c.source, '--library', library, '--expect', c.id,
              ...(replace ? ['--replace'] : []), ...(repair ? ['--repair'] : []), ...(installed > repaired.length ? ['--same-change'] : [])], progress, quitting.signal);
            installed += 1;
            if (repair) {
              repaired.push(c.id);
              damaged.delete(c.id);
            }
            if (replace) replaced.push(c.id);
            return lostIn(line);
          }, () => (i === todo.length - 1 ? finish() : Promise.resolve()));
          results.push({ ...base, outcome: 'installed', ...lost });
        } catch (e) {
          if (!(e instanceof PackageToolError)) {
            results.push({ ...base, outcome: 'failed', ...said(motionFailure(e)) });
            continue;
          }
          importFailed(c.source, e.failure);
          if (e.failure.reason === CATALOG_SYNC_UNCONFIRMED) {
            unconfirmed = true;
            damaged.delete(c.id);
            results.push({ ...base, outcome: 'failed', reason: CATALOG_SYNC_UNCONFIRMED });
          } else results.push({ ...base, outcome: 'failed', ...said(e.failure) });
        }
      }
      if (!finished && (installed > 0 || unconfirmed)) await finish();
    } finally {
      hold.release();
    }
    return { ok: true, results };
  }

  /** Before the characters `gone` leave the library: the current one, when she is among them, is switched to the default, or to the
   *  first other one. Who is current then, or the reply that refuses. */
  async function leave(doc: ReturnType<typeof readCatalogDocument>, gone: string[], hold: CharacterHold): Promise<{ current: string | null } | { refused: ReturnType<typeof refusal> }> {
    const sw = ctx.switcher!, others = doc.entries.map((e) => e.id).filter((x) => !gone.includes(x)), read = await agentdCharacter(ctx);
    const current = read !== undefined ? read : sw.current, leaving = current !== null && gone.includes(current);
    if (gone.length === 0 || others.length === 0) return { current };
    // Without a linked renderer the switch only remembers the target while agentd stays on her, and when agentd does not
    // answer either, the one removed may be the one it speaks as.
    if (sw.current === null && (leaving || (read === undefined && ctx.agentd))) return { refused: refusal(NOT_LINKED()) };
    if (!leaving) return { current };
    const target = doc.defaultCharacter !== null && others.includes(doc.defaultCharacter) ? doc.defaultCharacter : others[0]!;
    const outcome = await hold.switchOutcome(target);
    if (outcome.kind === 'failed') return { refused: { ok: false, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) } };
    if (outcome.kind !== 'switched') return { refused: refusal(outcome.kind === 'noAvatar' ? NOT_LINKED() : CHANGED()) };
    return { current: target };
  }

  /** Restarts the renderer and agentd when the library, now of `ids`, lacks the one they run as; whether it did. */
  function restartedWithout(ids: string[], current: string | null, why: string): boolean {
    const sw = ctx.switcher!, { supervisor } = ctx;
    if (!supervisor || (ids.length > 0 && [sw.current, current].every((c) => c === null || ids.includes(c)))) return false;
    ctx.log(`${why}: restarting children`);
    sw.emptied?.();
    supervisor.restart();
    supervisor.restartAvatar?.();
    return true;
  }

  /** Takes the last change to the library back: packages, outfits, motions, dances and their switches. */
  async function undoChange(catalog: string, change: string): Promise<OpAnswer<'character.undo'>> {
    const hold = ctx.switcher?.hold(), library = ['--library', dirname(catalog)];
    if (!hold) return refusal(BUSY());
    try {
      return await withoutSync(ctx, async () => {
        // A deletion of memories the user asked for ends before she comes back.
        await recoverUninstallCleanups();
        const last = asObject((await run(ctx, 'character_tool', ['last-change', ...library])).change);
        const changed = (last?.characters ?? []) as { id: string; kind: string }[];
        const left = await leave(readCatalogDocument(catalog), changed.filter((c) => c.kind === 'imported').map((c) => c.id), hold);
        if ('refused' in left) return left.refused;
        const had = asObject(readDoc(keptSwitches(dirname(catalog))));
        const { ids, characters } = await run(ctx, 'character_tool', ['undo', ...library, '--change', change, ...(ctx.agentd ? ['--state-dir', dirname(ctx.agentd.runtimePath)] : [])]) as { ids: string[]; characters: string[] };
        if (had) {
          configStore.update(ctx.config.path, (config) => {
            const all = { ...asObject(config.mod_settings) }, before = asObject(had.mod_settings);
            for (const id of characters) {
              if (before?.[id] === undefined) delete all[id];
              else all[id] = before[id];
            }
            return { ...config, mod_settings: all };
          });
          for (const id of characters) {
            const wore = asObject(had.last_appearance)?.[id];
            if (typeof wore === 'string' && ctx.config.supportDir !== null) saveLastAppearance(ctx.config.supportDir, id, wore);
          }
        }
        for (const id of characters) damaged.delete(id);
        if (restartedWithout(ids, left.current, 'change undone')) rosterChanged();
        else await published({ installed: 1, replaced: characters, repaired: [], unconfirmed: false });
        return { ok: true };
      });
    } catch (e) {
      if (e instanceof MotionFailureError) return { ok: false, ...said(e.failure) };
      throw e;
    } finally {
      hold.release();
    }
  }

  /** Uninstalls `id`; `intent`: agentd's record under which it also deletes her memory; `more`: undo takes it back with the last change. */
  async function removePackage(catalog: string, id: string, removingDamage: boolean, intent: string | null, more: boolean): Promise<OpAnswer<'character.removePackage'>> {
    const hold = ctx.switcher?.hold();
    if (!hold) return refusal(BUSY());
    const remove = async () => {
      const doc = readCatalogDocument(catalog), entry = doc.entries.find((e) => e.id === id);
      if (removingDamage !== (entry !== undefined && damaged.get(id) === entry.package)) return catalogChanged();
      if (!removingDamage && entry) {
        // A healthy package that broke since the page read it.
        try {
          readCatalogEntry(doc.root, entry);
        } catch {
          return catalogChanged();
        }
      }
      const left = await leave(doc, removingDamage ? [] : [id], hold);
      if ('refused' in left) return left.refused;
      const args = ['remove', id, '--library', dirname(catalog), ...(more ? ['--same-change'] : [])];
      if (removingDamage) {
        if (!(await scanDamage(catalog)).has(id)) return catalogChanged();
        if (!await ctx.confirm(i18n.t('appMain:character.confirmRemoveDamaged', { id }))) return CANCELLED;
        args.push('--damaged');
      }
      if (intent !== null) args.push('--cleanup', dirname(ctx.agentd!.runtimePath), intent);
      let ids: string[];
      try {
        ids = (await run(ctx, 'character_tool', args)).ids as string[];
      } catch (e) {
        if (motionFailure(e).reason !== CATALOG_SYNC_UNCONFIRMED) throw e;
        damaged.delete(id);
        rosterChanged();
        ctx.log(`character removal ${id}: ${CATALOG_SYNC_UNCONFIRMED}`);
        return { ok: false, reason: CATALOG_SYNC_UNCONFIRMED };
      }
      damaged.delete(id);
      rosterChanged();
      // Before the restart below, which takes agentd away.
      const cleanup = intent === null ? null : await forgetCharacter(id, intent), { supervisor } = ctx;
      if (!restartedWithout(ids, left.current, `character ${id} removed`) && removingDamage && supervisor) {
        if (supervisor.state().kind !== 'running') supervisor.restart();
        if (supervisor.avatar().kind !== 'running') supervisor.restartAvatar();
      }
      return { ok: true, ...(cleanup && { cleanup }), ...(cleanup && cleanup.stage !== 'complete' && { forgetFailed: cleanup.detail ?? cleanup.stage }) };
    };
    try {
      return await withoutSync(ctx, remove);
    } finally {
      hold.release();
    }
  }

  if (ctx.surface === 'main' && ctx.config.supportDir !== null) void scratchCleaned(ctx, ctx.config.supportDir);

  return {
    'character.list': async () => {
      const catalog = ctx.library?.catalog;
      if (!catalog) throw new BridgeFailure('failed', NO_LIBRARY_DIR());
      const current = await currentCharacter(ctx);
      const doc = readCatalogDocument(catalog);
      // A copy: the read failures below join it, not the revision's scan.
      damaged = new Map(doc.entries.length === 0 ? [] : await revisionDamage(catalog, doc.revision).catch((e: unknown) => {
        const { reason, detail } = motionFailure(e);
        ctx.log(`character damage scan failed: ${reason}: ${detail}`);
        return [];
      }));
      const dances = readDoc(doc.root, 'mmd-library', 'index.json');
      return doc.entries.map((entry) => {
        let read: ReturnType<typeof readCatalogEntry> | null = null;
        try {
          read = readCatalogEntry(doc.root, entry);
        } catch {
          // Whether or not the scan marked it.
          damaged.set(entry.id, entry.package);
        }
        const at = installedAt(doc.root, entry);
        if (read === null || damaged.get(entry.id) === entry.package) {
          let listed = characterEntry({ id: entry.id }, entry.id, false);
          try {
            if (read) listed = characterEntry(read.json, entry.id, false);
          } catch { /* named by the catalog's id */ }
          return { ...listed, ...(at !== undefined && { installedAt: at }), damaged: true };
        }
        const { package: pkg, json } = read, active = entry.id === current;
        const art = (['head', 'portrait'] as const).filter((kind) => artEntry(pkg, json, kind) !== null)
          .map((kind) => [kind, `${SCHEME}://${HOST}/characters/${entry.id}/${kind}.png`]);
        let stage = false;
        try {
          stage = listsData(presentationOf(pkg, json, entry.id), 'interaction', 'stage.json');
        } catch { /* an unreadable bundle or presentation document: no showcase */ }
        const [outfits, motions] = ['outfit', 'motion'].map((kind) => readDoc(doc.root, 'user', entry.id, 'imports', kind, 'imports.json'));
        const [model, ...stay] = ['model', 'outfit', 'motion', 'voice-refs'].map((kind) => folderBytes(join(doc.root, 'user', entry.id, 'imports', kind)));
        const kept = stay.reduce((n, size) => n + size, 0);
        const imported = importsOf(pkg, outfits, motions, dances), gender = genderOf(pkg, json);
        const loadFailure = ctx.library?.unloadable(entry.id, entry.package);
        return { ...characterEntry(json, entry.id, active), version: json.version ?? '', stage, ...Object.fromEntries(art), bytes: pkg.bytes() + kept + model, keptBytes: kept,
          ...(at !== undefined && { installedAt: at }), ...(imported && { imports: imported }), ...(gender && { gender }),
          ...(isObject(json.origin) && { origin: json.origin }), ...(loadFailure && { loadFailure }), ...(active && looksOf(ctx, doc.root, entry.id, pkg, outfits)) };
      });
    },
    'character.switchTo': async ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'character id');
      if (damaged.has(id)) return { ok: false, stage: null, reason: 'invalid_package' };
      if (!ctx.switcher) throw new BridgeFailure('unavailable', NOT_LINKED());
      const outcome = await ctx.switcher.switchOutcome(id);
      switch (outcome.kind) {
        case 'switched': return { ok: true };
        case 'failed': return { ok: false, stage: outcome.stage, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
        case 'superseded': return { ok: false, stage: null, reason: 'superseded' };
        case 'noAvatar': throw new BridgeFailure('unavailable', NOT_LINKED());
      }
    },
    /** `inspect` tells what each file holds, by a panel (`folder`), a drop on her (`drop`, its token), a drop on the page (`paths`,
     *  from the preload), the source kept of an installed character (`rebuild`, its id) or another model file of an inspected one
     *  (`task`, `index`, `member`). `music` picks a motion's music. `start` imports: startImport. `cancel` stops a model's conversion. */
    'character.import': async ([request, paths], page) => {
      const bad = new BridgeFailure('bad_args', 'character.import');
      if (!isObject(request)) throw bad;
      if (request.step === 'cancel') return cancelImport(request.task as string);
      const reply = await replying(async () => {
        const catalog = ctx.library?.catalog;
        if (!catalog) throw fail('failed', NO_LIBRARY());
        return request.step === 'inspect' ? inspectImport(dirname(catalog), request, paths, page)
          : request.step === 'music' ? chooseMusic(request) : request.step === 'start' ? startImport(catalog, request) : null;
      });
      if (reply === null) throw bad;
      return reply;
    },
    /** What `character.undo` would take back, null for nothing. */
    'character.lastChange': async () => (ctx.library?.catalog
      ? (await run(ctx, 'character_tool', ['last-change', '--library', dirname(ctx.library.catalog)])).change as OpAnswer<'character.lastChange'> : null),
    'character.undo': ([change]) => {
      if (typeof change !== 'string' || !/^[0-9a-f]+$/.test(change)) throw new BridgeFailure('bad_args', 'character.undo');
      return ctx.library?.catalog ? undoChange(ctx.library.catalog, change) : refusal(NO_LIBRARY_DIR());
    },
    /** Of `id`; `{id, damaged: true}`, a damaged one, which the user confirms; `{id, intent}`, the memory cleanup of an earlier
     *  removal again; `{recover: true}`, every cleanup agentd still has. With `forget` agentd also deletes her memory and state;
     *  `more`: undo takes it back with the last change. */
    'character.removePackage': async ([of, forget, more]) => {
      const o = asObject(of), id = motionID(o ? o.id : of), removingDamage = o?.damaged === true;
      if (o?.recover === true) return recoverUninstallCleanups();
      if (id !== null && typeof o?.intent === 'string' && CLEANUP_INTENT.test(o.intent)) return { ok: true, cleanup: await forgetCharacter(id, o.intent) };
      if (id === null || (o && !removingDamage)) throw new BridgeFailure('bad_args', 'character.removePackage');
      const catalog = ctx.library?.catalog;
      if (!catalog) return refusal(NO_LIBRARY_DIR());
      try {
        return await removePackage(catalog, id, removingDamage, forget === true && !removingDamage ? randomUUID() : null, more === true);
      } catch (e) {
        if (e instanceof MotionFailureError) return { ok: false, ...said(e.failure) };
        throw e;
      }
    },
    'character.exportContents': ([of]) => {
      const id = motionID(of);
      if (id === null) throw new BridgeFailure('bad_args', 'character.exportContents');
      return replying(async () => {
        const line = await run(ctx, 'character_tool', ['export-list', id, '--library', libraryDir(ctx)]);
        return { ok: true as const, items: line.items as Extract<OpAnswer<'character.exportContents'>, { ok: true }>['items'], voice: line.recordings as boolean };
      });
    },
    /** Writes `id`'s package where the user chooses, without the additions `leftOut`. */
    'character.exportPackage': async ([of, leftOut]) => {
      const id = motionID(of);
      const without = Array.isArray(leftOut) ? leftOut.map((x) => (EXPORT_KINDS.includes(x?.kind) && motionID(x.id) !== null ? `--without=${x.kind}:${x.id}` : null)) : [null];
      if (id === null || without.includes(null)) throw new BridgeFailure('bad_args', 'character.exportPackage');
      const catalog = ctx.library?.catalog;
      if (!catalog) return refusal(NO_LIBRARY_DIR());
      const found = loadCatalogCharacter(catalog, id);
      if (found === null) return { ok: false, reason: 'unknown_character', detail: id };
      const picked = await picker.saveAs({ title: i18n.t('appMain:character.exportPack'), name: `${id}-${String(found.json.version ?? '')}.acchar`, extensions: ['acchar'] });
      if (picked === null) return CANCELLED;
      // Windows's panel keeps another suffix the user typed.
      const file = /\.acchar$/i.test(picked) ? picked : `${picked}.acchar`;
      // An install over her package while the export reads it would delete files under it.
      const hold = ctx.switcher?.hold();
      if (!hold) return refusal(BUSY());
      // character_tool refuses an existing output, and a failed export must not cost the file already there.
      const partial = join(dirname(file), `.${randomUUID()}.acchar`);
      try {
        await run(ctx, 'character_tool', ['export', id, '--library', dirname(catalog), '--output', partial, ...without as string[]], undefined, quitting.signal);
        renameSync(partial, file);
        return { ok: true, file };
      } catch (e) {
        if (e instanceof MotionFailureError) return { ok: false, ...said(e.failure) };
        throw e;
      } finally {
        hold.release();
        try {
          rmSync(partial, { force: true });
        } catch (error) {
          ctx.log(`character export temporary package cleanup failed: ${(error as NodeJS.ErrnoException).code}`);
        }
      }
    },
    'character.addHerMotion': ([of, id, title]) => {
      const expected = motionID(of), motion = motionID(id);
      if (expected === null || motion === null || typeof title !== 'string') throw new BridgeFailure('bad_args', 'character.addHerMotion');
      return addHerMotion(ctx, expected, motion, title);
    },
    'character.outfitFolder': async ([of, id]) => {
      const character = motionID(of), appearance = motionID(id), catalog = ctx.library?.catalog;
      if (character === null || appearance === null || !catalog) throw new BridgeFailure('bad_args', 'character.outfitFolder');
      const choose = () => picker.folder({ title: i18n.t('appMain:character.outfitFolder'), message: i18n.t('appMain:character.importOutfitMessage') });
      const more = ['--appearance', appearance];
      if (ctx.avatar?.currentCharacter === character) return importOutfit(ctx, choose, character, more);
      const hold = ctx.switcher?.hold();
      if (!hold) throw new BridgeFailure('busy', BUSY());
      try {
        const source = await choose();
        return source === null ? CANCELLED
          : await outfitFrom(ctx, dirname(catalog), character, source, more, () => Promise.resolve());
      } catch (e) {
        const { reason, detail } = motionFailure(e);
        throw new BridgeFailure(reason, detail);
      } finally {
        hold.release();
      }
    },
    'character.removeOutfit': ([of, id]) => {
      const expected = motionID(of), appearance = motionID(id);
      if (expected === null || appearance === null) throw new BridgeFailure('bad_args', 'character.removeOutfit');
      return onOutfit(editing(ctx, expected, async (library, character, link) => {
        await run(ctx, 'outfit_tool', ['remove', ...forHer(library, character), '--appearance', appearance]);
        // C3: the first appearance of her list is her default.
        const supportDir = ctx.config.supportDir, original = link.appearances[0]?.id;
        if (supportDir !== null && original !== undefined && lastAppearance(supportDir, character) === appearance) {
          saveLastAppearance(supportDir, character, original);
        }
        configStore.update(ctx.config.path, (config) => {
          const { [appearance]: gone, ...kept } = storedModSettings(config, character);
          return gone === undefined ? null : withModSettings(config, character, kept);
        });
        await reloadAvatar(ctx);
        return { ok: true, appearance: { id: appearance } };
      }));
    },
    'character.listImportedMotions': ([of]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('bad_args', 'character.listImportedMotions');
      return replying(async () => {
        const library = libraryDir(ctx), character = await expectCurrent(ctx, expected);
        return { ok: true as const, motions: importedMotions(await run(ctx, 'motion_tool', ['list', ...forHer(library, character)])) };
      });
    },
    'character.renameMotion': ([of, id, title]) => {
      const expected = motionID(of), action = motionID(id), name = motionTitle(title);
      if (expected === null || action === null || name === null) throw new BridgeFailure('bad_args', 'character.renameMotion');
      return edit(expected, async (her) => {
        const own = await libraryMotion(ctx, action);
        const { title: kept } = await run(ctx, 'motion_tool', ['rename', ...her, `--action=${action}`, `--title=${name}`]);
        if (own) await inLibrary(ctx, 'PUT', own.id, { title: name });
        return { id: action, title: kept as string };
      }, false);
    },
    'character.removeMotion': ([of, id, more]) => {
      const expected = motionID(of), action = motionID(id);
      if (expected === null || action === null) throw new BridgeFailure('bad_args', 'character.removeMotion');
      return edit(expected, async (her) => {
        // Read before the tool: afterwards nothing says which motion made it.
        const own = await libraryMotion(ctx, action);
        await run(ctx, 'motion_tool', ['remove', ...her, `--action=${action}`, ...(more === true ? ['--same-change'] : [])]);
        if (own) await inLibrary(ctx, 'DELETE', own.id);
        return { id: action };
      });
    },
    'character.importState': () => imports(ctx).tracker.state,
    'character.onImport': watch('character.onImport', imports(ctx).events),
    'character.onLooks': watch('character.onLooks', ctx.lookThumbs?.events ?? silentSource),
    'character.getPlaylist': async ([of]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      await expectCurrent(ctx, expected);
      return decodePlaylist(configStore.readStrict(ctx.config.path).motion_playlist);
    },
    'character.setPlaylist': async ([of, value]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('invalid_args', 'character id');
      const list = playlistArg(value);
      await expectCurrent(ctx, expected);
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
      const r = await make(ctx, '/motions/try', { prompt }, 'motion', TRY_IDLE_S, 'invalid');
      return 'made' in r ? { ok: true, id: r.made.id as string, seconds: r.made.length_s as number } : r;
    },
    'mocap.captureVideo': async ([opts], page) => {
      const o = asObject(opts) ?? {}, picked = page.picked.get(o.handle as string);
      if (picked?.purpose !== 'mocap_video') return { ok: false, reason: 'invalid_handle' };
      const r = await make(ctx, '/mocap/capture', { video_path: picked.path, max_seconds: o.maxSeconds }, 'motion', CAPTURE_IDLE_S);
      if (!('made' in r)) return r;
      const motion = r.made as { id: string; length_s: number };
      return { ok: true, id: motion.id, seconds: motion.length_s };
    },
    'mocap.listSources': () => ctx.mocapLive.listSources(),
    'mocap.pushFrame': async ([opts]) => {
      const o = asObject(opts) ?? {}, streamId = o.streamId as string, live = ctx.mocapLive;
      const ended = (reason: string) => ({ ok: false as const, streamId, reason });
      if (!ctx.agentd) return ended('offline');
      const mine = following;
      if (mine === null || mine.streamId !== streamId) return ended('stream_ended');
      if (!mine.follow) {
        let socket: WebSocket;
        try {
          socket = ctx.agentd.socket('/mocap/live/stream');
        } catch {
          return ended('offline');
        }
        mine.follow = new LiveFollow({ socket, frame: (part) => live.frame(mine.streamId, part), deliver: (pose) => live.sendLivePose(pose),
          ended: () => releaseLive(mine.streamId) });
      }
      const result = await mine.follow.next();
      if (!result.ok) return ended(result.reason);
      const { picture, body, pose } = result;
      let preview: Uint8Array | null = null;
      if (following === mine && Date.now() - mine.previewed >= PREVIEW_MS) {
        mine.previewed = Date.now();
        preview = await live.preview(mine.streamId).catch(() => null);  // null: the follow ended meanwhile, which the next call says
      }
      return {
        ok: true,
        streamId,
        ...(preview && { preview: Buffer.from(preview).toString('base64') }),
        dt: picture.dt,
        latencyMs: result.latencyMs,
        detected: body.detected_person === true,
        detectedFace: body.detected_face === true,
        faceControls: pose && Array.isArray(pose.face) ? pose.face.length : 0,
        delivered: result.delivered,
        timingMs: (body.timing_ms ?? {}) as Record<string, number>,
      };
    },
    'mocap.startLive': async ([opts]) => {
      const { streamId, sourceId } = asObject(opts) ?? {};
      if (typeof streamId !== 'string' || typeof sourceId !== 'string') throw new BridgeFailure('invalid_args', '{streamId, sourceId}');
      const live = ctx.mocapLive;
      endFollowing();
      const ticket: NonNullable<typeof following> = following = { streamId, follow: null, previewed: 0 };
      live.setActive(true);
      try {
        await live.start(streamId, sourceId);
        return { ok: true, streamId };
      } catch (e) {
        if (following === ticket) endFollowing();
        return { ok: false, streamId, reason: errorText(e) === 'permission_denied' ? 'permission_denied' : 'capture_unavailable' };
      }
    },
    'mocap.stopLive': async ([opts]) => {
      const streamId = asObject(opts)?.streamId as string;
      if (following?.streamId === streamId) endFollowing();
      return { ok: true, streamId };
    },
  };
}

/** config.json's `plugins.dance`, the registry's default while unset: off, no `mmd.*` op asks for a file or runs motion_tool. */
export function danceOn(ctx: { config: Pick<OpsContext['config'], 'path'> }): boolean {
  const on = asObject(configStore.readStrict(ctx.config.path).plugins)?.dance;
  return typeof on === 'boolean' ? on : DEFAULT_PLUGINS.dance;
}

function needDance(ctx: OpsContext): void {
  if (!danceOn(ctx)) throw fail('plugin_off', i18n.t('appMain:shared.danceOff'));
}

/** motion_tool `mmd-detail`'s detail as `mmd.detail` sends it (web `MmdDetail`). */
function mmdDetail(line: Json): MmdDetail {
  const d = line.detail as { id: string; source: string | null;
    face: { mapped: string[]; unmapped: string[]; blink_from_dance: boolean } | null; camera: { cuts: number[]; fov_deg: [number, number] } | null;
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
const mmdScanRoot = (supportDir: string): string => join(supportDir, 'tmp', 'mmd-scan');

/** Deletes every scan of `supportDir`: at start-up none is waiting for its import, at quit none will be imported. */
export function dropMmdScans(supportDir: string): void {
  rmSync(mmdScanRoot(supportDir), { recursive: true, force: true });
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

export function mmdOps(ctx: OpsContext, picker: ImportPicker = electronPicker): PageOps {
  /** The one scan waiting for its import and its folder, until a new scan, its import or `mmd.dropScan`. */
  let pending: { token: string; dir: string; scan: MmdScan } | null = null;
  const drop = () => {
    if (pending !== null) rmSync(pending.dir, { recursive: true, force: true });
    pending = null;
  };
  /** Counts the scans started; only the last one started may become pending. */
  let scans = 0;
  const waiting = (token: unknown) => {
    if (pending === null || pending.token !== token) throw scanGone();
    return pending;
  };
  const pickAudio = () => picker.file({ title: i18n.t('appMain:character.chooseAudio'), message: i18n.t('appMain:character.chooseAudioMessage'), extensions: BGM_EXTENSIONS });

  return {
    'mmd.list': () => replying(async () => {
      needDance(ctx);
      return { ok: true as const, entries: mmdEntries(await run(ctx, 'motion_tool', ['mmd-list', '--library', libraryDir(ctx)])) };
    }),
    /** Read-only: no switch hold, so it answers while another import runs. */
    'mmd.detail': ([value]) => {
      const id = motionID(value);
      if (id === null) throw new BridgeFailure('bad_args', 'mmd.detail');
      return replying(async () => {
        needDance(ctx);
        const library = libraryDir(ctx), character = await currentCharacter(ctx);
        if (character === null) throw fail('failed', i18n.t('appMain:shared.noLink'));
        return { ok: true as const, detail: mmdDetail(await run(ctx, 'motion_tool', ['mmd-detail', ...forHer(library, character), `--action=${id}`])) };
      });
    },
    /** `{folder}` asks in a panel; `{drop}` takes the files of the drop that token names, once. */
    'mmd.scan': ([options]) => {
      const o = asObject(options);
      if (typeof o?.folder !== 'boolean' && typeof o?.drop !== 'string') throw new BridgeFailure('bad_args', 'mmd.scan');
      return replying(async () => {
        needDance(ctx);
        const { supportDir } = ctx.config;
        if (!supportDir) throw fail('failed', NO_LIBRARY());
        // A token used or replaced leaves the pending scan alone: the page asks again with it when it opens again.
        const dropped = typeof o.drop === 'string' ? takeDropped(droppedDances, ctx, o.drop) : undefined;
        if (dropped === null) return CANCELLED;
        drop();
        const serial = ++scans;
        const paths = dropped ?? await picker.filesOrFolder({ title: i18n.t('appMain:character.importMmd'), message: i18n.t('appMain:character.importMmdMessage'),
          extensions: MMD_SCAN_EXTENSIONS, folder: o.folder as boolean });
        needDance(ctx);
        if (paths.length === 0) return CANCELLED;
        const token = randomUUID(), root = mmdScanRoot(supportDir), dir = join(root, token);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        try {
          const scan = scannedMmd(await run(ctx, 'motion_tool', ['mmd-scan', '--source', paths[0]!, ...paths.slice(1).flatMap((p) => ['--extra', p]),
            '--unpack-to', dir], undefined, quitting.signal));
          if (serial !== scans) throw fail('cancelled');
          pending = { token, dir, scan };
          return { ok: true as const, token, scan };
        } catch (e) {
          rmSync(dir, { recursive: true, force: true });
          throw e;
        }
      });
    },
    'mmd.dropScan': ([token]) => {
      if (pending?.token === token) drop();
      return undefined;
    },
    /** Adds music picked anywhere to the pending scan's audio; `audio` is its index there. */
    'mmd.pickScanAudio': ([token]) => replying(async () => {
      needDance(ctx);
      waiting(token);
      const path = await pickAudio();
      if (!danceOn(ctx)) drop();
      needDance(ctx);
      if (path === null) return CANCELLED;
      // The scan may have been replaced or dropped while the panel was open.
      const { scan } = waiting(token);
      let audio = scan.audio.findIndex((a) => a.path === path);
      if (audio < 0) audio = scan.audio.push({ path, name: basename(path) }) - 1;
      return { ok: true as const, scan, audio };
    }),
    /** Each item in turn; the first failure stops the rest and comes back with the actions already imported. */
    'mmd.importScan': async ([value]) => {
      const done: ImportedMotion[] = [];
      const reply = await replying(async () => {
        needDance(ctx);
        const taken = waiting(asObject(value)?.token), { scan } = taken, plan = mmdPlanArg(value, scan);
        const chosen = (flag: string, list: { path: string }[], index: number | null) => (index === null ? [] : [flag, list[index]!.path]);
        await editing(ctx, null, async (library, character) => {
          // From here the scan's folder is this import's; a new scan does not delete it.
          pending = null;
          try {
            for (const [i, item] of plan.items.entries()) {
              needDance(ctx);
              const body = scan.bodies[item.body]!;
              const reload = i === plan.items.length - 1 ? () => reloadAvatar(ctx) : async () => {};
              // `=` keeps a value that starts with `-` a value; the offset goes only with music.
              done.push(await imports(ctx).tracker.run('mmd', item.title, async (progress) => newMotion(ctx, character, await run(ctx, 'motion_tool', ['import',
                ...forHer(library, character), '--source', body.path, ...chosen('--morph', scan.faces, plan.face), ...chosen('--camera', scan.cameras, plan.camera),
                ...chosen('--bgm', scan.audio, plan.audio), ...(plan.audio === null || plan.bgmStartS === null ? [] : [`--bgm-start=${plan.bgmStartS}`]),
                `--title=${item.title}`, `--project=${plan.project}`, `--role=${body.label}`, ...(i > 0 ? ['--same-change'] : [])], progress, quitting.signal)), reload));
            }
          } catch (e) {
            // She loads the ones already published.
            if (done.length > 0) await reloadAvatar(ctx);
            throw e;
          } finally {
            rmSync(taken.dir, { recursive: true, force: true });
          }
        });
        return { ok: true as const };
      });
      return { ...reply, actions: done };
    },
    'mmd.setMedia': ([id, media]) => {
      const action = motionID(id), { bgm: choice, bgmStartS } = asObject(media) ?? {};
      if (action === null || (choice !== 'pick' && choice !== 'none') || !(bgmStartS === null || Number.isFinite(bgmStartS))) {
        throw new BridgeFailure('bad_args', 'mmd.setMedia');
      }
      return replying(async () => {
        needDance(ctx);
        const choose = async () => {
          const bgm = choice === 'pick' ? await pickAudio() : null;
          return choice === 'pick' && bgm === null ? null : { bgm };
        };
        return choosing(ctx, null, choose, async ({ bgm }, library, character) => {
          needDance(ctx);
          const changed = await imports(ctx).tracker.run('mmd', bgm === null ? '' : motionImportTitle(bgm), async (progress) => importedMotion(await run(ctx,
            'motion_tool', ['mmd-media', ...forHer(library, character), `--action=${action}`, ...(bgm === null ? ['--no-bgm'] : ['--bgm', bgm,
              ...(bgmStartS === null ? [] : [`--bgm-start=${bgmStartS}`])])], progress, quitting.signal)), () => reloadAvatar(ctx));
          return { ok: true as const, action: changed };
        });
      });
    },
    'mmd.syncState': () => ctx.mmdSync?.sync.state ?? MMD_SYNC_IDLE,
    'mmd.onSync': watch('mmd.onSync', ctx.mmdSync?.events ?? silentSource),
  };
}
