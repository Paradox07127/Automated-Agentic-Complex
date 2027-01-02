// `character.*` and `mmd.*`: the roster with its art, switching, packages, motions, dances and outfits; `motion.tryGenerate`
// and `mocap.*`.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { letters, type MmdScan, type MmdSong, NAME_MAX } from '../../../../../protocol/ui-bridge/motion.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { detailOf, MAX_DETAIL } from '../../common/c3.ts';
import { appendLog, recordError, slip } from '../log.ts';
import {
  ART_TYPES, type ArtKind, importedMotions, mmdEntries, type MotionFailure,
  MotionFailureError, motionID, motionTitle, resultLine, toolFailure,
} from '../../common/character.ts';
import { type ImportProgress, RELOADING } from '../../common/import-state.ts';
import { isObject } from '../../common/json.ts';
import type { PageSession } from '../../common/page.ts';
import { WEAPON } from '../../common/placement.ts';
import { danceOn, needDance } from '../dances.ts';
import {
  BGM_EXTENSIONS, CHARACTER_DROP_EXTENSIONS, extensionOf, type HeldFile, heldPackage, IMPORT_EXTENSIONS, importedDance, importedMotion, inspectedFile, LYRICS_EXTENSIONS, MMD_SCAN_EXTENSIONS, mmdMediaArg, mmdPlanArg,
  motionImportTitle, type Picture, scannedMmd,
} from '../../common/imports.ts';
import { silentSource } from '../../common/push.ts';
import { type ModValues, storedModSettings, withModSettings } from '../../common/looks.ts';
import type { SwitchOutcome } from '../../common/switch.ts';
import { HOST, SCHEME } from '../../common/ui.ts';
import { NotSentError } from '../agentd/client.ts';
import { forgetAppearance, forgetRemovedCharacter, pickFolder, type PickKind, saveLastAppearance, savePickFolder, updateState } from '../placement/store.ts';
import { savedAppearance } from '../../common/placement.ts';
import { fileFilter, filesOrFolderProperties } from '../platform/index.ts';
import { lastAppearance } from '../renderer/looks.ts';
import type { Part } from '../../common/capture.ts';
import { LiveFollow } from '../stream/follow.ts';
import { readCatalogDocument } from '../catalog.ts';
import { drawn } from '../config.ts';
import { type Character, type Listed, ownLooks, type Roster } from '../roster.ts';
import { type AvatarHost, LIBRARY, libraryMotion, MOTION_EDITS, seeFromKept, stopDances } from './avatar.ts';
import type { OpsContext, PageOps } from './context.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { ImportedMotion, MmdDetail, ModelOrigin, MotionFileResult } from '../../../../../web/src/bridge/protocol.ts';
import { watch } from './events.ts';
import { reloadAvatar } from './holding.ts';
import { configStore } from '../config-store.ts';
import { saveAt, writeJson } from '../files.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

type Json = Record<string, unknown>;

/** Between two pictures of the followed window for the page. */
const PREVIEW_MS = 30;
const NOT_LINKED = () => i18n.t('appMain:shared.notLinked');
const NO_LIBRARY = () => i18n.t('appMain:character.noLibrary');
const NO_LIBRARY_DIR = () => i18n.t('appMain:shared.noLibraryDir');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');
const BUSY = () => i18n.t('appMain:shared.switchingOrImporting');
const STALE_CHECK = () => i18n.t('appMain:shared.staleScan');

const fail = (reason: string, detail = '') => new MotionFailureError({ reason, detail });
/** A `{ok: false}` reply whose reason is a finished sentence (BridgeFailure's `failed`). */
const refusal = (detail: string): { ok: false; reason: string; detail?: string } => ({ ok: false, reason: 'failed', detail });
const EXPORT_KINDS = ['outfit', 'motion', 'music'];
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
async function run(ctx: OpsContext, script: 'motion_tool' | 'dance_tool' | 'model_tool' | 'character_tool' | 'outfit_tool', args: string[],
  progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<Json> {
  const { last, status, stderr } = await ctx.library.runTool(`${script}.py`, args, progress, signal);
  if (status === 0) return resultLine(last, script);
  if (script === 'character_tool') throw new PackageToolError(packageToolFailure(stderr));
  const failure = toolFailure(stderr), source = args.indexOf('--source') + 1 || args.indexOf('--bgm') + 1;
  if (script !== 'model_tool' && source > 0 && !signal?.aborted) importFailed(ctx, args[source]!, failure);
  throw new MotionFailureError(failure);
}

/** A file not imported: a log line and an `import_failed` record, but for what is no fault; the tool's own error has its record (tools.ts). */
function importFailed(ctx: OpsContext, source: string, failure: MotionFailure): void {
  const { reason, detail } = said(failure);
  if (reason === 'busy' || reason === 'already_imported') return;
  ctx.log(`import ${source} failed: ${reason}${detail === undefined ? '' : `: ${detail}`}`);
  if (reason === 'internal' || reason === 'internal_error') return;
  recordError(ctx.config.supportDir, { component: 'shell', code: 'import_failed', message: reason, ...(detail !== undefined && { detail }), fault: { cause: 'bad_input' } });
}

/** A look that a change brought `character` or took from her, or the change of her package. */
interface KeptLook {
  character: string;
  /** The looks of her package before the change of it, as agentd read them; `look` is absent then. */
  looks?: string[];
  look?: {
    id: string;
    /** Its switches before the change; absent for none. */
    switches?: ModValues;
    /** What she wears after the change unless the user has chosen another since. */
    wears: string | null;
  };
  /** What she wore before the change; null: the first look of her package. */
  wore: string | null;
}

/** The KeptLooks of the change that made the library what it is. `looks`: beside what `character_tool.py undo` puts back; `undone`:
 *  the undo itself left them, in the step that changed the library back, and finishUndo has not put them back yet. */
const keptLooks = (root: string, of: 'looks' | 'undone' = 'looks') =>
  join(root, '.undo', String(asObject(readDoc(root, 'current.json'))?.revision), `${of}.json`);

/** False when undo can take the change back but `kept` was not written for it. */
function keepLook(ctx: OpsContext, root: string, kept: KeptLook): boolean {
  const { character, look } = kept;
  const switches = look && storedModSettings(configStore.read(ctx.config.path) ?? {}, character)[look.id];
  try {
    const file = keptLooks(root);
    // A change taken back together with the last one starts with what that one kept.
    return !existsSync(dirname(file)) || writeJson(file, [...readDoc(file) as KeptLook[] | null ?? [], { ...kept, ...(look && { look: { ...look, switches } }) }], ctx.log);
  } catch (e) {
    ctx.log(`the look for undo was not kept: ${errorText(e)}`);
    return false;
  }
}

/** Config.json with `switches` as the ones of `character`'s look; undefined drops them. */
function withSwitches(config: Json, character: string, appearance: string, switches?: ModValues): Json {
  const { [appearance]: _now, ...others } = storedModSettings(config, character);
  return withModSettings(config, character, switches === undefined ? others : { ...others, [appearance]: switches });
}

/** Puts back the switches and the looks worn before the change that the last undo took back, each once; throws while the
 *  record cannot be read or one of the two files cannot take its part. The characters whose look changed. */
export function finishUndo(config: { path: string; supportDir: string }, catalog: string): string[] {
  const file = keptLooks(dirname(catalog), 'undone'), kept = (readDoc(file) as KeptLook[] | null ?? []).reverse();
  if (kept.length === 0) return [];
  // Written with each part: names the record whose part a file has, so that one left behind undoes nothing the user sets later.
  const undone = statSync(file).mtimeMs;
  configStore.update(config.path, (now) => (now.undone === undone ? null
    : { ...kept.reduce((next, { character, look }) => (look ? withSwitches(next, character, look.id, look.switches) : next), now), undone }));
  const redressed: string[] = [], { entries } = readCatalogDocument(catalog);
  const written = updateState(config.supportDir, (state) => {
    if (state.undone === undone) return state;
    const worn = { ...asObject(state.last_appearance) };
    for (const { character, look, looks = [], wore } of kept) {
      const now = savedAppearance({ last_appearance: worn }, character);
      const lacks = now !== null && looks.length > 0 && !looks.includes(now) && !entries.some((e) => e.id === now && e.worn_by === character);
      if (wore === now || !(look ? now === look.wears : lacks)) continue;
      worn[character] = wore ?? undefined;
      redressed.push(character);
    }
    return { ...state, last_appearance: worn, undone };
  });
  if (!written) throw new Error('the look worn before the undo was not written to state.json');
  try {
    rmSync(file);
  } catch (e) {
    appendLog(config.supportDir, 'companion', `undo record not deleted, tried again later: ${errorText(e)}`);
  }
  return redressed;
}

/** `body`, a change of the library, while she is held. What the last undo has not put back comes first: the change drops its record. */
function changing<T>(ctx: OpsContext, body: Parameters<typeof ctx.switcher.hold<T>>[0], wait?: AbortSignal): Promise<T> {
  return ctx.switcher.hold(async (switchTo) => {
    const { catalog } = ctx.library, redressed = catalog ? finishUndo(ctx.config, catalog) : [];
    if (redressed.some((id) => id === ctx.avatar.currentCharacter)) await reloadAvatar(ctx);
    return body(switchTo);
  }, wait);
}

/** A thrown failure as motion_tool's `{reason, detail}`. */
function motionFailure(e: unknown): MotionFailure {
  if (e instanceof MotionFailureError) return e.failure;
  if (e instanceof BridgeFailure) return { reason: e.code, detail: e.detail };
  slip(e);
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

/** `work`'s reply, or why its tool failed or it may not hold her, as `{ok: false}`; any other error stays one. */
async function answered<T>(work: Promise<T>): Promise<T | { ok: false; reason: string; detail?: string }> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof MotionFailureError) return { ok: false, ...said(e.failure) };
    if (e instanceof BridgeFailure && e.code === 'busy') return refusal(e.detail);
    throw e;
  }
}

interface PickOptions { kind: PickKind; title: string; message: string; extensions: string[] }

/** The dances one run of dance_tool takes in; a stop waits for the run under way, so that the dances counted stay. */
const MMD_BATCH = 10;

/** The open panels the imports ask with; null or empty when cancelled. */
export interface ImportPicker {
  file(o: PickOptions): Promise<string | null>;
  folder(o: Omit<PickOptions, 'extensions'>): Promise<string | null>;
  /** Files and folders, or one stage, where one panel takes both, else what `folder` says. `fromDownloads`: the panel opens in 下载. */
  filesOrFolder(o: PickOptions & { folder: boolean; fromDownloads?: boolean }): Promise<string[]>;
  saveAs(o: { title: string; name: string; extensions: string[] }): Promise<string | null>;
}

async function openPanel(supportDir: string, o: Omit<PickOptions, 'extensions'> & { extensions?: string[]; fromDownloads?: boolean },
  properties: ('openFile' | 'openDirectory' | 'multiSelections')[]): Promise<string[]> {
  const { app, BrowserWindow, dialog } = await import('electron');
  const options = { title: o.title, message: o.message, properties, filters: o.extensions && [fileFilter(o.title, o.extensions)],
    defaultPath: o.fromDownloads ? app.getPath('downloads') : await pickFolder(supportDir, o.kind) };
  const window = BrowserWindow.getFocusedWindow();
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  if (result.canceled) return [];
  savePickFolder(supportDir, o.kind, result.filePaths);
  return result.filePaths;
}

const electronPicker = (supportDir: string): ImportPicker => ({
  file: async (o) => (await openPanel(supportDir, o, ['openFile']))[0] ?? null,
  folder: async (o) => (await openPanel(supportDir, o, ['openDirectory']))[0] ?? null,
  filesOrFolder: (o) => openPanel(supportDir, o, filesOrFolderProperties(o.folder).filter((p) => o.kind !== 'stage' || p !== 'multiSelections')),
  saveAs: async (o) => {
    const { BrowserWindow, dialog } = await import('electron');
    // With a filter the panel appends the extension before it asks about overwriting, on macOS and Windows alike.
    const options = { title: o.title, defaultPath: o.name, filters: [fileFilter(o.title, o.extensions)] };
    const window = BrowserWindow.getFocusedWindow();
    const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    return result.canceled || !result.filePath ? null : result.filePath;
  },
});

const imports = (ctx: OpsContext) => ctx.switcher.imports;

/** Aborted at the app's quit: stops the import and export tools still running. */
const quitting = new AbortController();
export const stopTools = (): void => quitting.abort();

/** What an edit of the current character works on; `character_changed` when she is not `expected` (null: any). */
function editable(ctx: OpsContext, expected: string | null) {
  const { avatar: link, library: { catalog } } = ctx;
  if (!catalog) throw fail('failed', NO_LIBRARY());
  const character = link.currentCharacter;
  if (character === null) throw fail('failed', i18n.t('appMain:shared.notConnected'));
  if (expected !== null && character !== expected) throw fail('character_changed', CHANGED());
  return { library: dirname(catalog), link, character };
}

/** `body` on the current character (`expected`: editable) while she is held. */
async function editing<T>(ctx: OpsContext, expected: string | null,
  body: (library: string, character: string, link: AvatarHost) => Promise<T>): Promise<T> {
  editable(ctx, expected);
  return changing(ctx, () => {
    const { library, character, link } = editable(ctx, expected); // the hold may have waited for a switch
    return body(library, character, link);
  });
}

/** Before a panel opens for what will hold her. */
function needFree({ switcher: sw }: OpsContext): void {
  if (sw.taken) throw fail('busy', BUSY());
}

/** `editing` with what the panel of `choose` answers (null: cancelled). The switch is free while the panel is open; a character
 *  changed by then is refused. */
async function choosing<C, T>(ctx: OpsContext, expected: string | null, choose: () => Promise<C | null>,
  body: (chosen: C, library: string, character: string, link: AvatarHost) => Promise<T>): Promise<T | typeof CANCELLED> {
  const { character } = editable(ctx, expected);
  needFree(ctx);
  const chosen = await choose();
  return chosen === null ? CANCELLED : editing(ctx, character, (...on) => body(chosen, ...on));
}

async function inLibrary(ctx: OpsContext, method: 'PUT' | 'DELETE', motion: string, json?: object): Promise<void> {
  const { status, body } = await ctx.agentd.json(method, `${LIBRARY}/${encodeURIComponent(motion)}`, json);
  if (status >= 300) throw fail('internal', agentdError(status, body).code);
}

const forHer = (library: string, character: string) => ['--library', library, '--character', character];

/** The motion that `result` of an import names, switched on: one she had before may have been off when it was deleted. */
async function newMotion(ctx: OpsContext, character: string, result: Json): Promise<ImportedMotion> {
  const motion = importedMotion(result);
  await ctx.agentd.json('PUT', MOTION_EDITS, { character_id: character, switches: { [motion.id]: true } })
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
    await imports(ctx).run('motion', name, async (progress) => {
      for (const [i, { title, args }] of parts.entries()) {
        if (signal.aborted) break;
        try {
          actions.push(await newMotion(ctx, character, await run(ctx, 'motion_tool', ['import', ...forHer(library, ctx.avatar.dressed(character)), '--source', source,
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
    const action = await imports(ctx).run('motion', title, async () => {
      const { status, body } = await ctx.agentd.json('POST', `${LIBRARY}/${encodeURIComponent(motion)}/table`);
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

/** She loads her package again when it changed the one she shows. */
async function outfitFrom(ctx: OpsContext, library: string, character: string, source: string, more: string[]): Promise<OpAnswer<'character.outfitFolder'>> {
  const name = basename(source);
  let made = false;
  const line = await imports(ctx).run('outfit', name, async (progress) => {
    try {
      const result = await run(ctx, 'outfit_tool', ['import', ...forHer(library, character), '--source', source, ...more], progress, quitting.signal);
      made = result.made === true;
      const { id } = result.appearance as { id: string };
      if (made) keepLook(ctx, library, { character, look: { id, wears: id }, wore: lastAppearance(ctx.config.supportDir, character) });
      return result;
    } catch (e) {
      // outfit_tool does not say which folder failed.
      const { reason, detail } = motionFailure(e);
      throw fail(reason, `${name}: ${detail}`);
    }
  }, async () => {
    if (!made) return;
    if (ctx.avatar.currentCharacter === character) await reloadAvatar(ctx);
    else ctx.preview?.packagesChanged();
  });
  const appearance = line.appearance as { id: string; name: string };
  return { ok: true, appearance: { id: appearance.id, name: appearance.name }, warnings: (line.warnings ?? []) as string[] };
}

/** Makes `character`'s outfit again from the mod folder kept of it; she loads her package again when it is the one she shows. */
function rebuildOutfit(ctx: OpsContext, library: string, character: string, appearance: string, conversion: Conversion): Promise<Json> {
  const signal = AbortSignal.any([conversion.stop.signal, quitting.signal]);
  const name = ownLooks(ctx.library.roster.of(character)).find((a) => a.id === appearance)?.name ?? appearance;
  return imports(ctx).run('outfit', name, (progress) => changing(ctx, async () => {
    signal.throwIfAborted();
    const { appearance: made, warnings } = await run(ctx, 'outfit_tool', ['rebuild', ...forHer(library, character), '--appearance', appearance], (p) => {
      conversion.installing = p.stage === 'publish';
      progress(p);
    }, signal);
    progress(RELOADING);
    if (ctx.avatar.currentCharacter === character) await reloadAvatar(ctx);
    else ctx.preview?.packagesChanged();
    return { ok: true, id: appearance, name: (made as { name: string }).name, leftOut: [], warnings };
  }, signal)).catch((e: unknown) => {
    if (signal.aborted && !conversion.installing) throw fail('cancelled');
    throw e;
  });
}

/** outfit_tool's import of the mod folder `choose` answers (null: cancelled) into the current character (`expected`: editing). */
function importOutfit(ctx: OpsContext, choose: () => Promise<string | null>, expected: string, more: string[] = []): Promise<OpAnswer<'character.outfitFolder'>> {
  return onOutfit(choosing(ctx, expected, choose, (source, library, character) => outfitFrom(ctx, library, character, source, more)));
}

/** agentd's character (`GET /state`); while agentd does not answer, the switch's current one. Null for none. */
async function currentCharacter(ctx: OpsContext): Promise<string | null> {
  const read = await agentdState(ctx);
  return read ? read.character : ctx.switcher.current;
}

/** agentd's `GET /state`: its character, null without one; null when it does not answer. */
async function agentdState(ctx: OpsContext): Promise<{ character: string | null } | null> {
  const reply = await ctx.agentd.json('GET', '/state').catch(() => null);
  return reply?.status === 200 ? reply.body as { character: string | null } : null;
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
  if (!ctx.library.catalog) throw fail('failed', NO_LIBRARY_DIR());
  return dirname(ctx.library.catalog);
}

/** A library file's JSON: undefined without the file, null when it is not JSON; throws when it cannot be read. */
function readDoc(...parts: string[]): unknown {
  let text: string;
  try {
    text = readFileSync(join(...parts), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A model of the user's as a look of the character `of`. */
function modelLook(ctx: OpsContext, root: string, of: string, m: Listed): Json {
  const look = { id: m.id, name: m.name, desc: '', kind: 'imported', ownModel: true, ...(m.installed_at !== null && { importedAt: m.installed_at }) };
  if ('unreadable' in m) return { ...look, damaged: true, ...(m.unreadable.code === 'package_of_another_version' && { outdated: 'rebuild' }) };
  const loadFailure = ctx.library.unloadable(m.id, m.package);
  const { default: thumb } = ctx.lookThumbs.urls({ of, character: m.id, package: join(root, ...m.package.split('/')), overlay: null, looks: [{ id: 'default' }] });
  return { ...look, ...(m.origin && { origin: m.origin }), ...(loadFailure && { loadFailure }), ...(thumb && { thumb }) };
}

/** What `c` can wear, the looks of her package and then the `models` of the user's, and the weapon the renderer reported; nothing
 *  while it shows another character. */
function looksOf(ctx: OpsContext, root: string, c: Character, models: Listed[]): Json {
  const avatar = ctx.avatar;
  if (avatar.currentCharacter !== c.id) return {};
  const own = models.some((m) => m.id === avatar.currentAppearance) ? ownLooks(c) : avatar.appearances;
  const thumbs = ctx.lookThumbs.urls({ of: c.id, character: c.id, package: join(root, ...c.package.split('/')), overlay: c.overlay,
    looks: own.map((a) => ({ id: a.id, kind: a.kind })) });
  const imported = new Map(c.outfits.map((o) => [o.id, Date.parse(o.created_at)]));
  const missing = own.length === 0 ? [] : c.outfits.filter((o) => !own.some((a) => a.id === o.id));
  const wore = lastAppearance(ctx.config.supportDir, c.id);
  const appearances = own.map((a) => ({ id: a.id, name: a.name, desc: a.desc ?? '', ...(a.kind && { kind: a.kind }),
    ...(a.kind === 'imported' && { warnings: c.warnings[a.id] ?? [] }), ...(thumbs[a.id] && { thumb: thumbs[a.id] }),
    ...(a.kind === 'imported' && imported.get(a.id) && { importedAt: imported.get(a.id) }) }));
  return { appearances: [...appearances, ...models.map((m) => modelLook(ctx, root, c.id, m))], ...(avatar.layers.some((l) => l.id === WEAPON) && { weaponShown: !avatar.hiddenLayers.includes(WEAPON) }),
    ...(missing.length > 0 && { missingOutfits: missing.map(({ id, name, folder }) => ({ id, name, folder })) }),
    ...(own.length > 0 && wore !== null && ![...own, ...models].some((a) => a.id === wore) && { lostLook: wore }) };
}

/** Seconds agentd may send nothing while it makes a clip from a prompt: the service's cold start (up to 200 s), the generate (up
 *  to 30 s) and the retarget. */
const TRY_IDLE_S = 300;
/** The same for a clip from a video: the cold start (up to 200 s) and the analysis (up to 120 s). */
const CAPTURE_IDLE_S = 360;

/** `key` of agentd's one-line answer to `path`, or why there is none; `invalid`: the reason of a 400. */
async function make(ctx: OpsContext, path: string, body: Json, key: string, idle: number, invalid?: string):
  Promise<{ made: Json } | { ok: false; reason: string }> {
  try {
    let answer: Json | null = null;
    // `ndjson` is the request that takes its own idle timeout.
    const reply = await ctx.agentd.ndjson(path, body, (line) => { answer = line; }, idle);
    if (reply.status !== 200) answer = reply.body;
    const made = (answer as Json | null)?.[key], error = (answer as Json | null)?.error;
    if (reply.status === 200 && isObject(made)) return { made };
    return { ok: false, reason: reply.status === 400 && invalid ? invalid : typeof error === 'string' ? error : `HTTP ${reply.status}` };
  } catch (e) {
    slip(e);
    return { ok: false, reason: e instanceof NotSentError ? 'offline' : errorText(e) };
  }
}

/** One package found by `character_tool check`; web/src/bridge/character.ts says what its fields mean. */
type PackageCandidate = { index: number; source: string; file: string } & ({ id: string; name: string; incomingVersion: string;
  installedVersion: string | null; installedPackage: string | null; relation: 'new' | 'newer' | 'older' | 'same' | 'same_version_different_content';
  installedImports: { outfits: number; motions: number }; outfitsLeft: { id: string; name: string }[]; ownModel: boolean; damaged: boolean; about: Json } | { error: string });

async function checkedPackages(rows: Json[], picture: Picture): Promise<PackageCandidate[]> {
  const candidates: PackageCandidate[] = [];
  // Read pictures in drop order so the first files get the shared budget.
  for (const [index, row] of rows.entries()) {
    const at = { index, source: row.source as string, file: basename(row.source as string) };
    candidates.push(('error' in row ? { ...at, error: row.error }
      : { ...at, id: row.id, name: row.name, incomingVersion: row.incoming_version, installedVersion: row.installed_version, installedPackage: row.installed_package, relation: row.relation,
        installedImports: row.installed_imports, outfitsLeft: row.outfits_left, ownModel: row.own_model, damaged: row.damaged, about: await heldPackage(row, picture) }) as PackageCandidate);
  }
  return candidates;
}

/** What character_tool install's result says of the replaced package's imports it could not carry over. */
function lostIn(line: Json): { notCarriedOver?: string[]; notKept?: string[] } {
  const { not_carried_over: names, not_kept: gone } = line as { not_carried_over?: string[]; not_kept?: string[] };
  return { ...(names?.length ? { notCarriedOver: names } : {}), ...(gone?.length ? { notKept: gone } : {}) };
}

/** Where the app instance of `supportDir` keeps the files of the inspections and conversions that run, and its unpacked MMD scans. */
const importFiles = (supportDir: string, kind: 'model-import' | 'mmd-scan') => join(supportDir, 'tmp', kind);

/** Deletes them all: at start-up no import runs and no scan waits for its import, at quit none will be imported. */
export function dropImportFiles(supportDir: string): void {
  for (const kind of ['model-import', 'mmd-scan'] as const) rmSync(importFiles(supportDir, kind), { recursive: true, force: true });
}

/** A file still open on Windows must not turn a completed import into a failure. */
async function discardScratch(ctx: OpsContext, dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    ctx.log(`import files not deleted: ${errorText(e)}`);
  }
}

/** `body` with a directory of its own for the tools' files, deleted after it, when the tools have ended. */
async function inScratch<T>(ctx: OpsContext, body: (scratch: string) => Promise<T>): Promise<T> {
  const { supportDir } = ctx.config;
  const root = importFiles(supportDir, 'model-import');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(root, 'import-'));
  try {
    return await body(scratch);
  } finally {
    await discardScratch(ctx, scratch);
  }
}

/** The picture bytes one inspection sends the page, eight of the largest a tool writes. */
const PICTURE_BUDGET = 64 * 1024 * 1024;

/** One inspection's reader of the tools' pictures as data URLs, for the page reads no local file; null without a picture, and
 *  from the one on that passes the budget. */
function pictures(signal: AbortSignal): Picture {
  let left = PICTURE_BUDGET;
  return async (path) => {
    if (typeof path !== 'string' || left < 0) return null;
    left -= (await stat(path)).size;
    return left < 0 ? null
      : `data:image/${extname(path) === '.jpg' ? 'jpeg' : extname(path).slice(1)};base64,${await readFile(path, { encoding: 'base64', signal })}`;
  };
}

/** What the library keeps of the model the installed character `id` was made from. */
function keptModel(library: string, id: string): { path: string; member: string; name: string; base: string | null; physics: boolean; garments: boolean } {
  const dir = join(library, 'user', id, 'imports', 'model');
  try {
    const { member, name, base, physics, garments } = JSON.parse(readFileSync(join(dir, 'imports.json'), 'utf8')) as
      { member: string; name: string; base?: { id: string }; physics?: boolean; garments?: boolean };
    return { path: join(dir, 'source.zip'), member, name, base: base?.id ?? null, physics: physics === true, garments: garments === true };
  } catch {
    throw fail('unsupported_model:no_source', id);
  }
}

/** Only active captures need to hear when the screen is taken away. */
const liveFollowEnds = new Set<(reason: string) => void>();

/** Ends every live follow at once: no picture is taken and no pose reaches her after this. */
export function endLiveFollows(reason = 'capture_unavailable'): void {
  for (const end of liveFollowEnds) end(reason);
}

/** An inspected file; `bgm`: the music file a motion was given. */
interface InspectedFile { path: string; held: HeldFile; bgm?: string | undefined }

const holds = ({ held }: InspectedFile, kind: unknown) => kind === held.kind || held.also.some((k) => k === kind);

/** A model's conversion under way; once `installing` it cannot be cancelled. */
interface Conversion { task: string; stop: AbortController; installing: boolean; ended: Promise<void> }

export function characterOps(ctx: OpsContext, picker: ImportPicker = electronPicker(ctx.config.supportDir)): PageOps {
  /** The live follow at hand; its stream opens with the page's first mocap.pushFrame. */
  let following: { streamId: string; follow: LiveFollow | null; previewed: number; asked: boolean } | null = null;

  /** Gives up the screen and her pose. */
  function releaseLive(streamId: string): void {
    liveFollowEnds.delete(endFollowing);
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

  /** The packages of an inspection, until their install or the next inspection. */
  let checked: { token: string; candidates: PackageCandidate[] } | null = null;
  /** The files of the last `character.import` inspection, until the next; `rebuild`: the installed character they are the kept source of. */
  let inspected: { task: string; files: InspectedFile[]; packages: PackageCandidate[]; rebuild: { id: string; name: string } | null } | null = null;
  let inspecting: AbortController | null = null;
  let converting: Conversion | null = null;
  function rosterChanged(): void {
    ctx.library.rosterChanged();
    ctx.preview?.packagesChanged();
  }

  /** `body` on `expected` while she is held; then she loads the package again, unless `reload` is false. */
  function edit<T extends object>(expected: string, body: (character: string[]) => Promise<T>, reload = true) {
    return replying(() => changing(ctx, async () => {
      // Read while held, so no switch can start between the read and the tool.
      const library = libraryDir(ctx), character = await expectCurrent(ctx, expected);
      const result = await body(forHer(library, ctx.avatar.dressed(character)));
      if (reload) await reloadAvatar(ctx);
      return { ...result, ok: true as const };
    }));
  }

  /** What only `id` remembers goes; rejects, with everything of hers kept, when agentd does not do it. */
  async function forgetCharacter(id: string): Promise<void> {
    const { status, body } = await ctx.agentd.json('DELETE', `/memory?scope=character&character=${id}`)
      .catch(() => { throw new BridgeFailure('offline', 'agentd is unreachable'); });
    if (status !== 200) throw new BridgeFailure(agentdError(status, body).code, `DELETE /memory status ${status}`);
  }

  /** The library has new packages: the roster and the preview read them, and she loads again when what she shows was replaced. */
  async function published(o: { installed: string[]; replaced: string[]; repaired?: boolean }): Promise<void> {
    rosterChanged();
    if (o.installed.length === 0) return;
    const current = await currentCharacter(ctx), { supervisor } = ctx;
    // A renderer stopped for want of a character starts on the new roster; one showing a replaced package loads it again.
    if (current === null) {
      ctx.log('first character imported: restarting children');
      supervisor.restart();
      void ctx.library.roster.agentdIs('stopped');
      supervisor.restartAvatar();
      return;
    }
    const hers = o.replaced.includes(ctx.avatar.dressed(current));
    // No renderer has shown anyone since the start: it may have refused the package that is replaced now.
    if ((o.repaired || hers && ctx.switcher.current === null) && startStopped()) return;
    if (hers) await reloadAvatar(ctx);
  }

  /** Starts agentd and the renderer where they do not run: the damaged package that is gone now may be why. Whether the renderer was started. */
  function startStopped(): boolean {
    const { supervisor } = ctx;
    if (supervisor.state().kind !== 'running') supervisor.restart();
    const avatar = supervisor.avatar().kind !== 'running';
    if (avatar) supervisor.restartAvatar();
    return avatar;
  }

  /** What the file or folder `path` holds; a tool that fails says why in `error`. */
  async function inspectFile(library: string, path: string, member: string | null, base: string | null, signal: AbortSignal,
    picture: Picture): Promise<HeldFile> {
    try {
      // Only files go straight to the batch package check. A directory with the same suffix can hold a model.
      if (extname(path).toLowerCase() === '.acchar' && (await stat(path).catch(() => null))?.isFile()) {
        return inspectedFile({ kind: 'package' }, picture);
      }
      return await inScratch(ctx, async (scratch) => inspectedFile(await run(ctx, 'model_tool', ['inspect', path, '--library', library, '--scratch', scratch,
        ...(member === null ? [] : [`--member=${member}`]), ...(base === null ? [] : [`--character=${base}`])], undefined, signal), picture));
    } catch (e) {
      const { reason: code, detail } = motionFailure(e);
      if (code === 'file_in_use' || code === 'file_access_denied') ctx.log(`import ${path} failed: ${code}: ${detail}`);
      return { kind: null, also: [], model: null, error: { code, detail } };
    }
  }

  /** character_tool check of the packages at `paths`, each with what the import window shows of it. */
  function inspectPackages(library: string, paths: string[], signal: AbortSignal, picture: Picture): Promise<PackageCandidate[]> {
    return inScratch(ctx, async (scratch) => {
      const rows = await run(ctx, 'character_tool', ['check', ...paths, '--library', library, '--scratch', scratch], undefined, signal) as unknown as Json[];
      for (const row of rows) if ('error' in row) ctx.log(`import ${row.source as string} failed: ${row.error as string}`);
      return checkedPackages(rows, picture);
    });
  }

  /** The inspection as the page gets it: the packages by candidate, every other file by its index. */
  function inspectionReply({ task, files, packages }: NonNullable<typeof inspected>): Json {
    return { ok: true, task, packages: packages.map(({ source, ...shown }) => shown),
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
      paths = await picker.filesOrFolder({ kind: 'character', title, message: title, extensions: guide ? CHARACTER_DROP_EXTENSIONS : IMPORT_EXTENSIONS, folder: pick, fromDownloads: guide });
      if (signal.aborted || paths.length === 0) throw fail('cancelled');
      // Answered before the files are read, which takes seconds: only so does the page know the panel is gone.
      return { ok: true, drop: handDroppedImport(ctx, paths) };
    }
    base ??= await currentCharacter(ctx);
    const files: InspectedFile[] = [], picture = pictures(signal);
    const isMusic = (path: string) => BGM_EXTENSIONS.includes(extensionOf(path)), music = paths.filter(isMusic);
    for (const path of [...paths.filter((p) => !isMusic(p)), ...music]) {
      // One song beside one motion is its music; beside dance files it is theirs.
      if (music.length === 1 && path === music[0] && files.every((f) => f.held.kind !== 'dance')) {
        const motions = files.filter((f) => holds(f, 'motion'));
        if (motions.length === 1) {
          motions[0]!.bgm = path;
          continue;
        }
      }
      files.push({ path, held: await inspectFile(library, path, kept?.member ?? (again ? member as string : null), base, signal, picture) });
      if (signal.aborted) throw fail('cancelled');
    }
    if (again) {
      again.files[index as number] = { ...files[0]!, bgm: again.files[index as number]!.bgm };
      return inspectionReply(again);
    }
    if (kept && files[0]!.held.model) Object.assign(files[0]!.held.model, { physics: kept.physics, garments: kept.garments, ...(kept.base === null && { base: null }) });
    const holding = files.filter((f) => f.held.kind === 'package').map((f) => f.path);
    const packages = holding.length > 0 ? await inspectPackages(library, holding, signal, picture) : [];
    if (signal.aborted || page.generation !== generation) throw fail('cancelled');
    const made = inspected = { task: randomUUID(), files, packages, rebuild: kept && { id: rebuild as string, name: kept.name } };
    if (packages.length > 0) checked = { token: made.task, candidates: packages };
    // It ends with the page document that asked for it.
    const { task: token } = made;
    page.subscribe(generation, 'character.import', 0, { subscribe: () => () => letGo(token) });
    return inspectionReply(made);
  }

  /** The music the user picks for the inspected motion `index`; its start takes it when the page keeps it. */
  async function chooseMusic(request: Json): Promise<Json> {
    const file = inspected !== null && inspected.task === request.task ? inspected.files[request.index as number] : undefined;
    if (file === undefined) throw scanGone();
    const path = await picker.file({ kind: 'music', title: i18n.t('appMain:character.chooseBgm'), message: i18n.t('appMain:character.chooseBgmMessage'), extensions: BGM_EXTENSIONS });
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

  /** Converts the model while the page may still switch her, then holds her and installs the package made of it. `more`: whether
   *  `base`, empty for none, wears it as a look, what of hers a new character starts with, whether it takes her materials, whether it swings by its own physics, and whether her clothes can be pulled off. */
  async function importModel(library: string, conversion: Conversion, name: string, base: string,
    from: { source: string; member: string; more: string[] } | { rebuild: string; more: string[] }): Promise<Json> {
    const signal = AbortSignal.any([conversion.stop.signal, quitting.signal]);
    const rebuilt = 'rebuild' in from ? [from.rebuild] : [];
    try {
      return await imports(ctx).run('package', name, (progress) => inScratch(ctx, async (scratch) => {
        const common = ['--library', library, '--scratch', scratch, '--out', join(scratch, 'made.acchar'), `--base=${base}`];
        const model = await run(ctx, 'model_tool', 'rebuild' in from ? ['rebuild', from.rebuild, ...common, ...from.more]
          : ['build', from.source, ...common, `--member=${from.member}`, `--name=${name}`, ...from.more],
        (p) => progress({ ...p, fraction: p.fraction * 0.95 }), signal);
        return changing(ctx, async () => {
          signal.throwIfAborted();
          conversion.installing = true;
          progress({ stage: 'publish', fraction: 0.95 });
          const lost = lostIn(await run(ctx, 'character_tool', ['install', model.package as string, '--library', library, '--model', model.model as string,
            ...(rebuilt.length > 0 ? ['--replace'] : [])], (p) => progress({ stage: 'publish', fraction: 0.95 + 0.05 * p.fraction }), quitting.signal));
          progress(RELOADING);
          await published({ installed: [model.character as string], replaced: rebuilt });
          return { ok: true, id: model.character, name: model.name, leftOut: model.left_out, ...lost };
        }, signal);
      }));
    } catch (e) {
      if (signal.aborted && !conversion.installing) throw fail('cancelled');
      const failure = motionFailure(e);
      importFailed(ctx, 'rebuild' in from ? from.rebuild : from.source, failure);
      throw e;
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
      case 'dance':
        needDance(ctx);
        return { ok: true, drop: handDroppedDance(ctx, known.map((f) => f.path)) };
      case 'outfit': return importOutfit(ctx, async () => file.path, character as string);
      case 'model': {
        const name = rebuild?.name ?? motionTitle(request.name), base = request.base === '' ? '' : motionID(request.base);
        if (name === null || base === null) return null;
        const more = request.look === true ? ['--worn'] : ['persona', 'voice'].filter((part) => Array.isArray(request.copy) && request.copy.includes(part)).map((part) => `--copy=${part}`);
        if (request.materials === true) more.push('--materials');
        const kept = typeof request.physics === 'boolean' ? [request.physics ? '--physics' : '--no-physics'] : [];
        if (typeof request.garments === 'boolean') kept.push(request.garments ? '--garments' : '--no-garments');
        return stoppable(task, (conversion) => importModel(dirname(catalog), conversion, name, base,
          rebuild ? { rebuild: rebuild.id, more: kept } : { source: file.path, member: file.held.model!.member as string, more: [...more, ...kept] }));
      }
      default: return null;
    }
  }

  /** `character.import`'s rebuild of one thing with the choices it was imported with: the user's model `character`, or `character`'s outfit `appearance`. */
  async function rebuildAsIs(library: string, request: Json): Promise<Json | null> {
    const { task, character, appearance } = request;
    if (typeof task !== 'string' || typeof character !== 'string' || !/^[a-z0-9_]+$/.test(character) || (appearance !== undefined && !(typeof appearance === 'string' && /^mod_[a-z0-9_-]+$/.test(appearance)))) return null;
    return stoppable(task, (conversion) => {
      if (appearance !== undefined) return rebuildOutfit(ctx, library, character, appearance as string, conversion);
      const { name, base } = keptModel(library, character);
      return importModel(library, conversion, name, base ?? '', { rebuild: character, more: [] });
    });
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

  /** `asked`: whether to replace an installed package, by the chosen candidates' index. */
  async function installPackages(catalog: string, token: string, asked: ReadonlyMap<number, boolean>): Promise<unknown> {
    if (checked === null || checked.token !== token) return refusal(STALE_CHECK());
    const library = dirname(catalog), { candidates } = checked;
    // `install`, else why the candidate is skipped; null for one the check could not read.
    const plan = (c: PackageCandidate) => ('error' in c ? null : !asked.has(c.index) ? 'not_selected' : c.relation === 'same' ? 'same'
      : c.relation !== 'new' && !asked.get(c.index) ? 'not_replaced' : 'install');
    const total = candidates.filter((c) => plan(c) === 'install').length;
    return answered(changing(ctx, async () => {
      // A conversion, which holds no one, may have started while the hold waited for the dance sync to stop.
      if (imports(ctx).state.running) return refusal(BUSY());
      checked = null;
      const results: Json[] = [], installed: string[] = [], replaced: string[] = [];
      let repaired = false, finished = false, index = 0;
      const finish = async () => {
        finished = true;
        await published({ installed, replaced, repaired });
      };
      for (const c of candidates) {
        const base = { index: c.index, name: 'error' in c ? c.file : c.name, id: 'error' in c ? null : c.id };
        const step = plan(c);
        if ('error' in c) {
          results.push({ ...base, outcome: 'failed', reason: c.error });
          continue;
        }
        if (step !== 'install') {
          results.push({ ...base, outcome: 'skipped', reason: step });
          continue;
        }
        const replace = c.relation !== 'new';
        if (replace) await ctx.library.roster.ask();
        const looks = ownLooks(ctx.library.roster.of(c.id)).map((a) => a.id);
        index++;
        try {
          const lost = await imports(ctx).run('package', i18n.t('appMain:character.packProgress', { index, total, name: c.name }), async (progress) => {
            const line = await run(ctx, 'character_tool', ['install', c.source, '--library', library, '--expect', c.id,
              ...(replace ? ['--replace', '--expect-installed', c.installedPackage!] : []), ...(installed.length > 0 ? ['--same-change'] : [])], progress, quitting.signal);
            installed.push(c.id);
            if (replace) {
              replaced.push(c.id);
              keepLook(ctx, library, { character: c.id, looks, wore: lastAppearance(ctx.config.supportDir, c.id) });
            }
            repaired ||= c.damaged;
            return lostIn(line);
          }, index === total ? finish : undefined);
          results.push({ ...base, outcome: 'installed', ...lost });
        } catch (e) {
          const failure = motionFailure(e);
          // Another package came in place of the one the window showed.
          const stale = failure.reason === 'upgrade_base_changed';
          if (e instanceof PackageToolError && !stale) importFailed(ctx, c.source, failure);
          results.push({ ...base, outcome: 'failed', ...(stale ? { reason: 'failed', detail: STALE_CHECK() } : said(failure)) });
        }
      }
      if (!finished && installed.length > 0) await finish();
      return { ok: true, results };
    }));
  }

  /** Before the characters `gone` leave the library: the current one, when she is among them, is switched to the default, or to the
   *  first other one. Who is current then, or the reply that refuses. */
  async function leave(doc: ReturnType<typeof readCatalogDocument>, gone: string[], switchTo: (id: string) => Promise<SwitchOutcome>): Promise<{ current: string | null } | { refused: ReturnType<typeof refusal> }> {
    const sw = ctx.switcher, others = doc.entries.filter((e) => e.worn_by === undefined && !gone.includes(e.id)).map((e) => e.id), read = await agentdState(ctx);
    const current = read ? read.character : sw.current, leaving = current !== null && gone.includes(current);
    if (gone.length === 0 || others.length === 0) return { current };
    // Without a linked renderer the switch only remembers the target while agentd stays on her, and when agentd does not
    // answer either, the one removed may be the one it speaks as.
    if (sw.current === null && (leaving || read === null)) return { refused: refusal(NOT_LINKED()) };
    if (!leaving) return { current };
    const target = doc.defaultCharacter !== null && others.includes(doc.defaultCharacter) ? doc.defaultCharacter : others[0]!;
    const outcome = await switchTo(target);
    if (outcome.kind === 'failed') return { refused: { ok: false, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) } };
    if (outcome.kind !== 'switched') return { refused: refusal(outcome.kind === 'noAvatar' ? NOT_LINKED() : CHANGED()) };
    return { current: target };
  }

  /** Restarts the renderer and agentd when the library, now of `ids`, lacks the one they run as; whether it did. */
  function restartedWithout(ids: string[], current: string | null, why: string): boolean {
    forgetRemovedCharacter(ctx.config.supportDir, ids);
    const { switcher: sw, supervisor } = ctx;
    if (ids.length > 0 && [sw.current, current].every((c) => c === null || ids.includes(c))) return false;
    ctx.log(`${why}: restarting children`);
    sw.emptied?.();
    supervisor.restart();
    void ctx.library.roster.agentdIs('stopped');
    supervisor.restartAvatar();
    return true;
  }

  /** Takes the last change to the library back: packages, outfits, motions, dances and their switches. */
  function undoChange(catalog: string, change: string): Promise<OpAnswer<'character.undo'>> {
    const library = ['--library', dirname(catalog)];
    return answered(changing(ctx, async (switchTo) => {
      configStore.readStrict(ctx.config.path); // finishUndo writes it: one that cannot be read refuses the undo
      const last = asObject((await run(ctx, 'character_tool', ['last-change', ...library])).change);
      const changed = (last?.characters ?? []) as { id: string; kind: string }[];
      const before = readCatalogDocument(catalog);
      const gone = changed.filter((c) => c.kind === 'imported').map((c) => c.id), left = await leave(before, gone, switchTo);
      if ('refused' in left) return left.refused;
      const models = before.entries.flatMap((e) => (e.worn_by !== undefined && gone.includes(e.id) ? [{ character: e.worn_by, look: { id: e.id, wears: e.id }, wore: null }] : []));
      const kept = keptLooks(dirname(catalog));
      // First in the file, so put back last: no switches.
      if (models.length > 0) writeJson(kept, [...models, ...readDoc(kept) as KeptLook[] | null ?? []], ctx.log);
      const { ids, characters } = await run(ctx, 'character_tool', ['undo', ...library, '--change', change]) as { ids: string[]; characters: string[] };
      let redressed: string[] = [];
      try {
        redressed = finishUndo(ctx.config, catalog);
      } finally {
        if (restartedWithout(ids, left.current, 'change undone')) rosterChanged();
        else await published({ installed: characters, replaced: [...characters, ...redressed] });
      }
      return { ok: true as const };
    }));
  }

  /** Uninstalls `id`; `forget`: what she remembers goes first, then her imports with the package; `more`: undo takes it back with the last change. */
  function removePackage(catalog: string, id: string, forget: boolean, more: boolean): Promise<OpAnswer<'character.removePackage'>> {
    return answered(changing(ctx, async (switchTo) => {
      const wasDamaged = await ctx.library.roster.unreadable(id) !== null, left = await leave(readCatalogDocument(catalog), [id], switchTo);
      // A damaged one may be current with no renderer up to switch with; the restart below takes her away.
      if ('refused' in left && !wasDamaged) return left.refused;
      const current = 'refused' in left ? await currentCharacter(ctx) : left.current;
      if (forget) await forgetCharacter(id);
      const args = ['remove', id, '--library', dirname(catalog), ...(forget ? ['--forget'] : []), ...(more ? ['--same-change'] : [])];
      const done = await answered(run(ctx, 'character_tool', args).then(({ ids }) => ({ ok: true as const, ids: ids as string[] })));
      if (!done.ok) return { ...done, ...(forget && { forgotten: true }) };
      rosterChanged();
      if (!restartedWithout(done.ids, current, `character ${id} removed`) && wasDamaged) startStopped();
      return { ok: true as const };
    }));
  }

  return {
    'character.list': async () => {
      const catalog = ctx.library.catalog;
      if (!catalog) throw new BridgeFailure('failed', NO_LIBRARY_DIR());
      // The catalog names the characters also while agentd does not come up.
      const said: Partial<Awaited<ReturnType<Roster['read']>>> = await ctx.library.roster.read().catch(() => ({}));
      const { character: current = ctx.switcher.current, characters = [] } = said;
      const { root, entries } = readCatalogDocument(catalog);
      return entries.filter((e) => e.worn_by === undefined).map((entry) => {
        const { id, name } = entry, c = characters.find((x) => x.id === id && x.package === entry.package);
        const renderEnabled = drawn(c && !('unreadable' in c) ? c : entry, ctx.platform);
        const bare = { id, en: '', appearances: [], voice: false, renderEnabled };
        // Not in an answer of agentd yet.
        if (c === undefined) return { ...bare, name, active: id === current };
        const at = c.installed_at !== null && { installedAt: c.installed_at };
        if ('unreadable' in c) return { ...bare, name: c.name, active: false, ...at, damaged: true,
          ...(c.unreadable.code === 'package_of_another_version' && { outdated: c.own_model ? 'rebuild' : 'import' }) };
        const loadFailure = ctx.library.unloadable(id, c.package), active = id === current;
        return { ...bare, name: c.name, en: c.en, active, voice: c.voice, version: c.version,
          ...Object.fromEntries((Object.keys(c.art) as ArtKind[]).map((kind) => [kind, `${SCHEME}://${HOST}/characters/${id}/${kind}.${ART_TYPES[kind]}`])),
          stickers: Object.fromEntries(Object.keys(c.stickers ?? {}).map((name) => [name, { src: `${SCHEME}://${HOST}/characters/${id}/stickers/${name}.webp`, fan: c.fan_stickers?.includes(name) ?? false }])), bytes: c.bytes, keptBytes: c.kept_bytes, ...at,
          ...(c.imports && { imports: c.imports }), ...(c.gender && { gender: c.gender }), ...(c.origin && { origin: c.origin as unknown as ModelOrigin }), ...(loadFailure && { loadFailure }),
          ...(active && renderEnabled !== false && looksOf(ctx, root, c, characters.filter((m) => m.worn_by === id))) };
      });
    },
    'character.switchTo': async ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'character id');
      const reason = await ctx.library.roster.unreadable(id);
      if (reason !== null) return { ok: false, stage: null, reason };
      const outcome = await ctx.switcher.switchOutcome(id);
      switch (outcome.kind) {
        case 'switched': return { ok: true };
        case 'failed': return { ok: false, stage: outcome.stage, reason: outcome.reason, ...(outcome.detail !== undefined && { detail: outcome.detail }) };
        case 'superseded': return { ok: false, stage: null, reason: 'superseded' };
        case 'noAvatar': throw new BridgeFailure('unavailable', NOT_LINKED());
      }
    },
    'character.prepare': ([id]) => {
      if (id !== null && (typeof id !== 'string' || id === '')) throw new BridgeFailure('invalid_args', 'character id');
      ctx.switcher.prepare(id);
      return null;
    },
    /** `inspect` tells what each file holds, by a panel (`folder`), a drop on her (`drop`, its token), a drop on the page (`paths`,
     *  from the preload), the source kept of an installed character (`rebuild`, its id) or another model file of an inspected one
     *  (`task`, `index`, `member`). `music` picks a motion's music. `start` imports: startImport. `rebuild`: rebuildAsIs. `cancel` stops a model's conversion. */
    'character.import': async ([request, paths], page) => {
      const bad = new BridgeFailure('bad_args', 'character.import');
      if (!isObject(request)) throw bad;
      if (request.step === 'cancel') return cancelImport(request.task as string);
      const reply = await replying(async () => {
        const catalog = ctx.library.catalog;
        if (!catalog) throw fail('failed', NO_LIBRARY());
        return request.step === 'inspect' ? inspectImport(dirname(catalog), request, paths, page)
          : request.step === 'music' ? chooseMusic(request) : request.step === 'start' ? startImport(catalog, request) : request.step === 'rebuild' ? rebuildAsIs(dirname(catalog), request) : null;
      });
      if (reply === null) throw bad;
      return reply;
    },
    /** What `character.undo` would take back, null for nothing. */
    'character.lastChange': async () => (ctx.library.catalog
      ? (await run(ctx, 'character_tool', ['last-change', '--library', dirname(ctx.library.catalog)])).change as OpAnswer<'character.lastChange'> : null),
    'character.undo': ([change]) => {
      if (typeof change !== 'string' || !/^[0-9a-f]+$/.test(change)) throw new BridgeFailure('bad_args', 'character.undo');
      return ctx.library.catalog ? undoChange(ctx.library.catalog, change) : refusal(NO_LIBRARY_DIR());
    },
    'character.removePackage': async ([of, forget, more]) => {
      const id = motionID(of);
      if (id === null) throw new BridgeFailure('bad_args', 'character.removePackage');
      const catalog = ctx.library.catalog;
      if (!catalog) return refusal(NO_LIBRARY_DIR());
      return removePackage(catalog, id, forget === true, more === true);
    },
    'character.exportContents': ([of]) => {
      const id = motionID(of);
      if (id === null) throw new BridgeFailure('bad_args', 'character.exportContents');
      return replying(async () => {
        const line = await run(ctx, 'character_tool', ['export-list', id, '--library', libraryDir(ctx)]);
        return { ok: true as const, items: line.items as Extract<OpAnswer<'character.exportContents'>, { ok: true }>['items'] };
      });
    },
    /** Writes `id`'s package where the user chooses, without the additions `leftOut`. */
    'character.exportPackage': async ([of, leftOut]) => {
      const id = motionID(of);
      const without = Array.isArray(leftOut) ? leftOut.map((x) => (EXPORT_KINDS.includes(x?.kind) && motionID(x.id) !== null ? `--without=${x.kind}:${x.id}` : null)) : [null];
      if (id === null || without.includes(null)) throw new BridgeFailure('bad_args', 'character.exportPackage');
      const catalog = ctx.library.catalog;
      if (!catalog) return refusal(NO_LIBRARY_DIR());
      const found = readCatalogDocument(catalog).entries.find((e) => e.id === id);
      if (found === undefined) return { ok: false, reason: 'unknown_character', detail: id };
      const picked = await picker.saveAs({ title: i18n.t('appMain:character.exportPack'), name: `${id}-${found.version}.acchar`, extensions: ['acchar'] });
      if (picked === null) return CANCELLED;
      const named = /\.acchar$/i.test(picked);
      let file = named ? picked : `${picked}.acchar`;
      // An install over her package while the export reads it would delete files under it.
      return answered(ctx.switcher.hold(async () => {
        // Windows's panel keeps another suffix the user typed and asked about that name only: a file that has the whole one stays,
        // and an empty file holds the free name while the package is made.
        for (let n = 2; !named; n++) {
          try {
            await writeFile(file, '', { flag: 'wx' });
            break;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new MotionFailureError(motionFailure(e));
            file = `${picked} ${n}.acchar`;
          }
        }
        try {
          await saveAt(file, (temp) => run(ctx, 'character_tool', ['export', id, '--library', dirname(catalog), '--output', temp, ...without as string[]], undefined, quitting.signal));
        } catch (e) {
          if (!named) await rm(file, { force: true }).catch(() => {}); // why the export failed says more
          throw e;
        }
        return { ok: true as const, file };
      }));
    },
    'character.addHerMotion': ([of, id, title]) => {
      const expected = motionID(of), motion = motionID(id);
      if (expected === null || motion === null || typeof title !== 'string') throw new BridgeFailure('bad_args', 'character.addHerMotion');
      return addHerMotion(ctx, expected, motion, title);
    },
    'character.outfitFolder': async ([of, id]) => {
      const character = motionID(of), appearance = motionID(id), catalog = ctx.library.catalog;
      if (character === null || appearance === null || !catalog) throw new BridgeFailure('bad_args', 'character.outfitFolder');
      const choose = () => picker.folder({ kind: 'mod', title: i18n.t('appMain:character.outfitFolder'), message: i18n.t('appMain:character.importOutfitMessage') });
      const more = ['--appearance', appearance];
      if (ctx.avatar.currentCharacter === character) return importOutfit(ctx, choose, character, more);
      return onOutfit((async () => {
        needFree(ctx);
        const source = await choose();
        return source === null ? CANCELLED : changing(ctx, () => outfitFrom(ctx, dirname(catalog), character, source, more));
      })());
    },
    'character.removeOutfit': ([of, id]) => {
      const expected = motionID(of), appearance = motionID(id);
      if (expected === null || appearance === null) throw new BridgeFailure('bad_args', 'character.removeOutfit');
      return onOutfit(editing(ctx, expected, async (library, character, link) => {
        const { supportDir } = ctx.config, worn = () => lastAppearance(supportDir, character);
        const forget = (wore: string | null, wears: string | null) => {
          // Undo finds the switches it could not keep where they are.
          if (!keepLook(ctx, library, { character, look: { id: appearance, wears }, wore })) return;
          configStore.update(ctx.config.path, (config) => (appearance in storedModSettings(config, character) ? withSwitches(config, character, appearance) : null));
        };
        if (readCatalogDocument(ctx.library.catalog!).entries.some((e) => e.id === appearance && e.worn_by === character)) {
          const wore = worn();
          await run(ctx, 'character_tool', ['remove', appearance, '--library', library]);
          rosterChanged();
          const taken = worn() === appearance; // not when the user chose another look meanwhile
          if (taken) forgetAppearance(supportDir, character);
          try {
            if (link.currentAppearance === appearance) await reloadAvatar(ctx);
          } finally {
            // After the reload: the renderer names the look of her own that she has now.
            forget(wore, taken ? worn() : wore);
          }
          return { ok: true, appearance: { id: appearance } };
        }
        await run(ctx, 'outfit_tool', ['remove', ...forHer(library, character), '--appearance', appearance]);
        // C3: the first appearance of her list is her default.
        const original = link.appearances[0]?.id, wore = worn();
        if (original !== undefined && wore === appearance) saveLastAppearance(supportDir, character, original);
        try {
          forget(wore, worn());
        } finally {
          await reloadAvatar(ctx);
        }
        return { ok: true, appearance: { id: appearance } };
      }));
    },
    'character.listImportedMotions': ([of]) => {
      const expected = motionID(of);
      if (expected === null) throw new BridgeFailure('bad_args', 'character.listImportedMotions');
      return replying(async () => {
        const library = libraryDir(ctx), character = await expectCurrent(ctx, expected);
        return { ok: true as const, motions: importedMotions(await run(ctx, 'motion_tool', ['list', ...forHer(library, ctx.avatar.dressed(character))])) };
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
    'character.importState': () => imports(ctx).state,
    'character.onImport': watch('character.onImport', imports(ctx).events),
    'character.onLooks': watch('character.onLooks', ctx.lookThumbs.events),
    'character.expressions': async () => {
      if (!ctx.library.catalog) throw new BridgeFailure('failed', NO_LIBRARY());
      const { character = ctx.switcher.current, characters } = await ctx.library.roster.read();
      if (character === null) throw new BridgeFailure('failed', NOT_LINKED());
      const c = characters.find((x) => x.id === ctx.avatar.dressed(character));
      if (c && 'unreadable' in c) throw new BridgeFailure('failed', i18n.t('appMain:character.expressionsFailed', { error: c.unreadable.detail ?? c.unreadable.code }));
      return c?.expressions ?? [];
    },
    'motion.tryGenerate': async ([prompt]) => {
      const r = await make(ctx, '/motions/try', { prompt }, 'motion', TRY_IDLE_S, 'invalid');
      return 'made' in r ? { ok: true, id: r.made.id as string, seconds: r.made.length_s as number, odd: (r.made.checks as string[]).length > 0 } : r;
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
      const mine = following;
      if (mine === null || mine.streamId !== streamId) return ended('stream_ended');
      mine.asked = true;
      if (!mine.follow) {
        let socket: WebSocket;
        try {
          socket = ctx.agentd.socket('/mocap/live/stream');
        } catch {
          endFollowing();
          return ended('offline');
        }
        const frame = (part: Part) => {
          const whole = mine.asked && Date.now() - mine.previewed >= PREVIEW_MS;
          if (whole) Object.assign(mine, { asked: false, previewed: Date.now() });
          return live.frame(mine.streamId, part, whole);
        };
        mine.follow = new LiveFollow({ socket, frame, deliver: (pose) => live.sendLivePose(pose), held: (on) => live.setHeld(on),
          ended: () => releaseLive(mine.streamId) });
      }
      const result = await mine.follow.next();
      if (!result.ok) return ended(result.reason);
      const { picture, body, pose } = result;
      return {
        ok: true,
        streamId,
        ...(picture.whole && { picture: { jpeg: Buffer.from(picture.whole).toString('base64'), joints: (body.joints2d ?? []) as [number, number, number][] } }),
        dt: picture.dt,
        latencyMs: result.latencyMs,
        detected: body.detected_person === true,
        legs: !(Number(body.legs) < .5),
        detectedFace: body.detected_face === true,
        faceControls: pose && Array.isArray(pose.face) ? pose.face.length : 0,
        delivered: result.delivered,
      };
    },
    'mocap.startLive': async ([opts]) => {
      const { streamId, sourceId } = asObject(opts) ?? {};
      if (typeof streamId !== 'string' || typeof sourceId !== 'string') throw new BridgeFailure('invalid_args', '{streamId, sourceId}');
      const live = ctx.mocapLive;
      endFollowing();
      const ticket: NonNullable<typeof following> = following = { streamId, follow: null, previewed: 0, asked: true };
      liveFollowEnds.add(endFollowing);
      live.setActive(true);
      try {
        await live.start(streamId, sourceId);
        // The renderers follow nothing while she dances.
        if (following === ticket) stopDances(ctx);
        return { ok: true, streamId };
      } catch (e) {
        if (following === ticket) endFollowing();
        slip(e);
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

/** dance_tool `detail`'s detail as `mmd.detail` sends it (web `MmdDetail`). */
function mmdDetail(line: Json): MmdDetail {
  const d = line.detail as { id: string; source: string | null;
    camera: MmdDetail['camera']; lanes: MmdDetail['lanes']; lyrics: MmdDetail['lyrics'] };
  return {
    id: d.id, source: d.source,
    camera: d.camera, lanes: d.lanes, lyrics: d.lyrics,
  };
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

export function mmdOps(ctx: OpsContext, picker: ImportPicker = electronPicker(ctx.config.supportDir)): PageOps {
  /** The one scan waiting for its import and its folder, until a new scan, its import or `mmd.dropScan`. */
  let pending: { token: string; dir: string; scan: MmdScan } | null = null;
  const drop = async () => {
    const old = pending;
    pending = null;
    if (old) await discardScratch(ctx, old.dir);
  };
  const allowed = async () => {
    if (!danceOn(ctx)) await drop();
    needDance(ctx);
  };
  /** The files of `mmd.pickMedia`, by the name the page has for each. */
  const picked = new Map<string, string>();
  /** The same of `mmd.pickStage`. */
  const pickedStages = new Map<string, MmdSong['stages'][number]>();
  /** Counts the scans started; only the last one started may become pending. */
  let scans = 0;
  /** Stops the import running now. */
  let importing: AbortController | null = null;
  const dances = () => {
    if (!ctx.dances) throw fail('failed', NO_LIBRARY());
    return ctx.dances;
  };
  /** The dance `id` is seen through its own camera or not, in the preview and on the desktop, where it plays there. */
  const seenThroughOwn = (id: string, on: boolean) => {
    ctx.preview?.camera(id, on);
    if (!on) seeFromKept(ctx, id);
    else if (ctx.avatar.actionProgress?.id === id) ctx.avatar.controlAction({ op: 'camera', on }).catch((e: unknown) => ctx.log(`dances: the camera of ${id} not switched: ${errorText(e)}`));
  };
  const danceArg = (value: unknown, op: string) => {
    const id = motionID(value);
    if (id === null) throw new BridgeFailure('bad_args', op);
    return id;
  };
  const waiting = (token: unknown) => {
    if (pending === null || pending.token !== token) throw scanGone();
    return pending;
  };
  const songOf = (token: unknown, song: unknown) => {
    const { scan } = waiting(token), of = scan.songs[song as number];
    if (of === undefined) throw new BridgeFailure('bad_args', 'song');
    return { scan, of };
  };
  const pickFile = (kind: unknown) => {
    if (kind !== 'audio' && kind !== 'lyrics') throw new BridgeFailure('bad_args', 'kind');
    return picker.file(kind === 'audio'
      ? { kind: 'music', title: i18n.t('appMain:character.chooseAudio'), message: i18n.t('appMain:character.chooseAudioMessage'), extensions: BGM_EXTENSIONS }
      : { kind, title: i18n.t('appMain:character.chooseLyrics'), message: i18n.t('appMain:character.chooseLyricsMessage'), extensions: LYRICS_EXTENSIONS });
  };
  /** The stages in what the user picks, the best first; empty when nothing was picked. */
  const pickStages = async (folder: unknown) => {
    if (typeof folder !== 'boolean') throw new BridgeFailure('bad_args', 'folder');
    const [source] = await picker.filesOrFolder({ kind: 'stage', title: i18n.t('appMain:character.chooseStage'), message: i18n.t('appMain:character.chooseStageMessage'),
      extensions: ['pmx', 'zip'], folder });
    await allowed();
    if (source === undefined) return [];
    const { stages } = await run(ctx, 'dance_tool', ['stages', '--source', source], undefined, quitting.signal);
    await allowed();
    return stages as MmdSong['stages'];
  };

  return {
    'mmd.list': () => replying(async () => {
      needDance(ctx);
      const entries = mmdEntries(await dances().list()), character = ctx.avatar.currentCharacter;
      if (character === null || ctx.avatar.dressed(character) === character) return { ok: true as const, entries };
      // The pages ask for the character by its id; the body it wears is what dances.
      const body = ctx.avatar.dressed(character);
      return { ok: true as const, entries: entries.map((e) => {
        const { [character]: _, ...failed } = e.failed;
        return { ...e, failed: { ...failed, ...(failed[body] !== undefined && { [character]: failed[body] }) } };
      }) };
    }),
    /** Read-only: no switch hold, so it answers while another import runs. */
    'mmd.detail': ([value]) => {
      const id = danceArg(value, 'mmd.detail');
      return replying(async () => {
        needDance(ctx);
        const character = await currentCharacter(ctx);
        if (character === null) throw fail('failed', i18n.t('appMain:shared.noLink'));
        return { ok: true as const, detail: mmdDetail(await dances().detail(ctx.avatar.dressed(character), id)) };
      });
    },
    /** `{folder}` asks in a panel; `{drop}` takes the files of the drop that token names, once. */
    'mmd.scan': ([options]) => {
      const o = asObject(options);
      if (typeof o?.folder !== 'boolean' && typeof o?.drop !== 'string') throw new BridgeFailure('bad_args', 'mmd.scan');
      return replying(async () => {
        needDance(ctx);
        const { supportDir } = ctx.config;
        // A token used or replaced leaves the pending scan alone: the page asks again with it when it opens again.
        const dropped = typeof o.drop === 'string' ? takeDropped(droppedDances, ctx, o.drop) : undefined;
        if (dropped === null) return CANCELLED;
        const serial = ++scans;
        const root = importFiles(supportDir, 'mmd-scan');
        const [, , paths] = await Promise.all([drop(), mkdir(root, { recursive: true, mode: 0o700 }),
          dropped ?? picker.filesOrFolder({ kind: 'dance', title: i18n.t('appMain:character.importMmd'), message: i18n.t('appMain:character.importMmdMessage'),
            extensions: [...MMD_SCAN_EXTENSIONS, ...LYRICS_EXTENSIONS], folder: o.folder as boolean })]);
        needDance(ctx);
        if (paths.length === 0 || serial !== scans) return CANCELLED;
        const token = randomUUID(), dir = join(root, token);
        try {
          const scan = scannedMmd(await run(ctx, 'dance_tool', ['scan', '--source', paths[0]!, ...paths.slice(1).flatMap((p) => ['--extra', p]),
            '--unpack-to', dir], undefined, quitting.signal));
          if (serial !== scans) throw fail('cancelled');
          needDance(ctx);
          pending = { token, dir, scan };
          const folder = paths.length === 1 && statSync(paths[0]!, { throwIfNoEntry: false })?.isDirectory() ? motionTitle(letters(basename(paths[0]!)).slice(0, NAME_MAX).join('')) : null;
          return { ok: true as const, token, scan, folder };
        } catch (e) {
          await discardScratch(ctx, dir);
          throw e;
        }
      });
    },
    'mmd.dropScan': async ([token]) => {
      if (pending?.token === token) await drop();
    },
    /** Adds music or lyrics picked anywhere to those of the pending scan's song `song`; `at` is the index there. */
    'mmd.pickScanFile': ([token, song, kind]) => replying(async () => {
      needDance(ctx);
      songOf(token, song);
      const path = await pickFile(kind);
      await allowed();
      if (path === null) return CANCELLED;
      // The scan may have been replaced or dropped while the panel was open.
      const { scan, of } = songOf(token, song), files = of[kind];
      let at = files.findIndex((f) => f.path === path);
      if (at < 0) at = files.push({ path, name: basename(path) }) - 1;
      return { ok: true as const, scan, at };
    }),
    /** Adds the stages in what is picked anywhere to those of the song `song`; `stage` is the index of the first of them there. */
    'mmd.pickScanStage': ([token, song, folder]) => replying(async () => {
      needDance(ctx);
      songOf(token, song);
      const found = await pickStages(folder);
      if (found.length === 0) return CANCELLED;
      const { scan, of } = songOf(token, song), [first] = found.map((stage) => {
        const at = of.stages.findIndex((s) => s.path === stage.path && s.model === stage.model);
        return at < 0 ? of.stages.push(stage) - 1 : at;
      });
      return { ok: true as const, scan, stage: first! };
    }),
    /** Every dance the plan names, a batch at a time: the library keeps the batches begun before `mmd.stopImport`, 舞蹈 off or a full disk. */
    'mmd.importScan': ([value]) => replying(async () => {
      needDance(ctx);
      const taken = waiting(asObject(value)?.token), plan = mmdPlanArg(value, taken.scan);
      const all = plan.songs.flatMap((of) => {
        const song = taken.scan.songs[of.song]!, chosen = (list: { path: string }[], index: number | null) => (index === null ? null : list[index]!.path);
        return of.items.map(({ body, title, faces, camera, stage, audio, bgmStartS, vocal, lyrics }) => ({ source: song.bodies[body]!.path, morph: faces.map((f) => song.faces[f]!.path),
          camera: chosen(song.cameras, camera), bgm: chosen(song.audio, audio), bgm_start: audio === null ? null : bgmStartS,
          vocal: chosen(song.audio, vocal && vocal.audio), vocal_start: vocal && vocal.offsetS, vocal_volume: vocal && vocal.volume,
          lyrics: chosen(song.lyrics, lyrics && lyrics.file), lyrics_start: lyrics && lyrics.offsetS,
          stage: stage === null ? null : song.stages[stage]!, title, project: of.project, role: song.bodies[body]!.label }));
      });
      const actions: ImportedMotion[] = [], failed: ({ title: string } & MotionFailure)[] = [];
      let left = all;
      // From here the scan's folder is this import's; a new scan does not delete it.
      pending = null;
      const library = libraryDir(ctx), stop = new AbortController(), signal = AbortSignal.any([stop.signal, quitting.signal]);
      const file = join(taken.dir, 'plan.json');
      const title = all.length === 1 ? all[0]!.title : i18n.t('appMain:character.dances', { count: all.length });
      try {
        await imports(ctx).run('mmd', title, async (progress) => {
          importing = stop;
          // A scan of loose files has no unpacked directory yet.
          await mkdir(taken.dir, { recursive: true, mode: 0o700 });
          while (left.length > 0 && !signal.aborted && danceOn(ctx)) {
            const batch = left.slice(0, MMD_BATCH), before = all.length - left.length;
            try {
              await writeFile(file, JSON.stringify(batch));
              if (signal.aborted) break;
              const { results } = await run(ctx, 'dance_tool', ['import', '--library', library, '--plan', file],
                (p) => progress({ stage: p.stage, fraction: (before + p.fraction * batch.length) / all.length,
                  ...(all.length > 1 && { total: all.length, done: before + (p.done ?? 0) }) }), quitting.signal) as { results: Json[] };
              for (const [i, result] of results.entries()) {
                if (result.ok !== false) actions.push(importedDance(result));
                else {
                  const failure = { reason: String(result.reason), detail: String(result.detail) };
                  importFailed(ctx, batch[i]!.source, failure);
                  failed.push({ title: batch[i]!.title, ...failure });
                }
              }
            } catch (e) {
              if (quitting.signal.aborted) break;
              // What stops the tool itself stops it for the others too.
              const failure = motionFailure(e);
              importFailed(ctx, batch[0]!.source, failure);
              failed.push(...left.map((dance) => ({ title: dance.title, ...failure })));
              left = [];
              break;
            }
            left = left.slice(batch.length);
          }
        });
      } finally {
        if (importing === stop) {
          importing = null;
          dances().changed();
        }
        await discardScratch(ctx, taken.dir);
      }
      const { avatar } = ctx, her = () => (avatar.hidden || avatar.currentCharacter === null ? null : avatar.dressed(avatar.currentCharacter));
      if (!quitting.signal.aborted) void dances().imported(her, actions.map((a) => a.id));
      return { ok: true as const, actions, failed, left: left.length };
    }),
    'mmd.stopImport': () => {
      importing?.abort();
      return undefined;
    },
    /** Asks for music or lyrics anywhere for `mmd.setMedia`: the page gets a name for the file, not its path. */
    'mmd.pickMedia': ([kind]) => replying(async () => {
      needDance(ctx);
      const path = await pickFile(kind);
      needDance(ctx);
      if (path === null) return CANCELLED;
      const file = randomUUID();
      picked.set(file, path);
      return { ok: true as const, file, name: basename(path) };
    }),
    'mmd.pickStage': ([folder]) => replying(async () => {
      needDance(ctx);
      const found = await pickStages(folder);
      if (found.length === 0) return CANCELLED;
      return { ok: true as const, stages: found.map((stage) => {
        const file = randomUUID();
        pickedStages.set(file, stage);
        return { file, name: stage.name };
      }) };
    }),
    'mmd.setMedia': ([value, media]) => {
      const id = danceArg(value, 'mmd.setMedia'), change = mmdMediaArg(media, picked, pickedStages);
      const args = (['bgm', 'vocal', 'lyrics'] as const).flatMap((key) => {
        const track: { file?: string; offsetS?: number; volume?: number; shown?: boolean } | null = change[key] === undefined ? {} : change[key];
        if (track === null) return [`--no-${key}`];
        return [...(track.file === undefined ? [] : [`--${key}=${picked.get(track.file)!}`]), ...(track.offsetS === undefined ? [] : [`--${key}-start=${track.offsetS}`]),
          ...(track.volume === undefined ? [] : [`--${key}-volume=${track.volume}`]),
          ...(track.shown === undefined ? [] : [track.shown ? `--${key}-shown` : `--no-${key}-shown`])];
      });
      if (change.stage === null) args.push('--no-stage');
      else if (change.stage !== undefined) {
        const { path, model } = pickedStages.get(change.stage.file)!;
        args.push(`--stage=${path}`, `--stage-model=${model}`);
      }
      if (change.useCamera !== undefined) args.push(change.useCamera ? '--use-camera' : '--no-use-camera');
      if (change.footIk !== undefined) args.push(`--foot-ik=${change.footIk}`);
      if (change.trim === null) args.push('--no-trim');
      else if (change.trim !== undefined) args.push('--trim', String(change.trim.from), String(change.trim.to));
      if (change.faceWeight !== undefined) args.push(`--face-weight=${change.faceWeight}`);
      if (change.marks !== undefined) args.push(`--marks=${JSON.stringify(change.marks.map(({ t, name }) => ({ t, name })))}`);
      return replying(async () => {
        needDance(ctx);
        const { useCamera } = change;
        // Not once the tool has ended: that takes a moment.
        if (useCamera !== undefined) seenThroughOwn(id, useCamera);
        try {
          return { ok: true as const, action: importedDance(await dances().change('media', id, args)) };
        } catch (e) {
          if (useCamera !== undefined) seenThroughOwn(id, !useCamera);
          throw e;
        }
      });
    },
    'mmd.rename': ([value, title]) => {
      const id = danceArg(value, 'mmd.rename'), name = motionTitle(title);
      if (name === null) throw new BridgeFailure('bad_args', 'mmd.rename');
      return replying(async () => {
        needDance(ctx);
        return { ok: true as const, title: (await dances().change('rename', id, [`--title=${name}`])).title as string };
      });
    },
    /** `mmd.restore` brings it back for some days. */
    'mmd.remove': ([value]) => {
      const id = danceArg(value, 'mmd.remove');
      return replying(async () => {
        needDance(ctx);
        await dances().change('remove', id);
        return { ok: true as const };
      });
    },
    'mmd.restore': ([value]) => {
      const id = danceArg(value, 'mmd.restore');
      return replying(async () => {
        needDance(ctx);
        await dances().change('restore', id);
        return { ok: true as const };
      });
    },
    'mmd.onBake': watch('mmd.onBake', ctx.dances?.events ?? silentSource),
  };
}
