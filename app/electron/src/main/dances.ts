// The songs every character shares (`<library>/mmd-library`): one is baked for a character when it is first played, into a
// cache of its own beside every package. dance_tool.py writes it; a song already there costs no process.
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DanceLyrics, LyricLine, MmdBake } from '../../../../protocol/ui-bridge/motion.mts';
import { asObject, errorText } from '../../../../protocol/ui-bridge/values.mts';
import { BridgeFailure } from '../common/bridge.ts';
import { resultLine, toolFailure } from '../common/character.ts';
import { i18n } from '../common/i18n.ts';
import type { ImportProgress } from '../common/import-state.ts';
import { DEFAULT_PLUGINS } from '../common/plugins.ts';
import { PushSource } from '../common/push.ts';
import { readCatalogDocument } from './catalog.ts';
import { configStore } from './config-store.ts';
import type { OpsContext, ToolResult } from './ops/context.ts';
import { slip } from './log.ts';

/** `BAKE` of dance_tool.py: a song of an earlier one is made again. */
const BAKE = 9;

export const isDance = (id: string): boolean => id.startsWith('mmd_');

interface DanceConfig { config: Pick<OpsContext['config'], 'path'> }

/** The switch as saved, even before every page has heard of it. */
export function danceOn(ctx: DanceConfig): boolean {
  const on = asObject(configStore.peek(ctx.config.path)?.plugins)?.dance;
  return typeof on === 'boolean' ? on : DEFAULT_PLUGINS.dance;
}

export function needDance(ctx: DanceConfig): void {
  if (!danceOn(ctx)) throw new BridgeFailure('plugin_off', i18n.t('appMain:shared.danceOff'));
}

interface DancesOptions extends DanceConfig {
  /** config.json `character_catalog`. */
  catalog: string;
  runTool(script: string, args: string[], progress: ((p: ImportProgress) => void) | undefined, signal: AbortSignal): Promise<ToolResult>;
  /** The most bytes the cache of every character together takes. */
  limitBytes(): number;
  /** The actions she plays, whose files stay. */
  playing(): string[];
  /** The songs, or what one of them holds, changed. */
  onChange(): void;
  log(line: string): void;
}

interface Bake { id: string; fraction: number; ahead: boolean; waiters: number; stop: AbortController; folder: Promise<string> }

export class Dances {
  /** What `mmd.onBake` sends: the songs being made that the user waits for. */
  readonly events = new PushSource('bake');
  private readonly options: DancesOptions;
  /** By character and song. */
  private readonly bakes = new Map<string, Bake>();
  /** Ends the wait of the last `detail`. */
  private reading: AbortController | null = null;
  /** New songs still to be made ahead, for `her`. */
  private coming: string[] = [];
  private her: () => string | null = () => null;
  private making: Promise<void> | null = null;
  private listed: Promise<Record<string, unknown>> | null = null;

  constructor(options: DancesOptions) {
    this.options = options;
  }

  private get library(): string { return dirname(this.options.catalog); }
  /** Each file the songs are made of, once. */
  get sources(): string { return join(this.library, 'mmd-library', 'sources'); }

  private async tool(args: string[], signal: AbortSignal = new AbortController().signal, progress?: (p: ImportProgress) => void): Promise<Record<string, unknown>> {
    const { last, status, stderr } = await this.options.runTool('dance_tool.py', args, progress, signal);
    if (signal.aborted) needDance(this.options);
    if (status !== 0) {
      const { reason, detail } = toolFailure(stderr);
      throw new BridgeFailure(reason, detail);
    }
    const warning = stderr.trim();
    if (warning !== '') this.options.log(`dance_tool ${args[0]} warning: ${warning}`);
    return resultLine(last, 'dance_tool');
  }

  /** dance_tool `list`, read once after each change. */
  list(): Promise<Record<string, unknown>> {
    const list = this.listed ??= this.tool(['list', '--library', this.library]);
    list.catch(() => { if (this.listed === list) this.listed = null; });
    return list;
  }

  /** The library's songs changed, or why one of them cannot be baked. */
  changed(): void {
    this.listed = null;
    this.options.onChange();
  }

  /** What the desktop shows of the song `id`: its title, the second its music starts from and its lyrics, null unless they are chosen to show. */
  async told(id: string): Promise<{ title: string; musicS: number; lyrics: (DanceLyrics & { offsetS: number }) | null }> {
    const { entries } = await this.list() as { entries: { id: string; title: string; bgm: { offset_s: number | null } | null; lyrics: { file: string; fonts: string[]; offset_s: number | null; shown: boolean } | null }[] };
    const song = entries.find((e) => e.id === id), sung = song?.lyrics?.shown ? song.lyrics : null;
    const shown = { title: song?.title ?? id, musicS: song?.bgm?.offset_s ?? 0 };
    try {
      return { ...shown, lyrics: sung && { offsetS: sung.offset_s ?? 0, ...(sung.file.endsWith('.ass') ? { script: sung.file, fonts: sung.fonts }
        : { lines: JSON.parse(readFileSync(join(this.sources, sung.file), 'utf8')) as LyricLine[] }) } };
    } catch (e) {
      this.options.log(`lyrics of ${id} not read: ${errorText(e)}`);
      slip(e);
      return { ...shown, lyrics: null };
    }
  }

  /** dance_tool `command` that changes the song `id`. */
  async change(command: 'rename' | 'remove' | 'restore' | 'media', id: string, args: string[] = []): Promise<Record<string, unknown>> {
    const line = await this.tool([command, '--library', this.library, `--action=${id}`, ...args]);
    this.changed();
    // A larger stage or longer music takes more of the cache.
    if (command === 'media') await this.trim().catch((e: unknown) => this.options.log(`dance cache not trimmed: ${errorText(e)}`));
    return line;
  }

  /** What the song `id` holds, baked for `character` first; a newer call gives up the wait of the one before. */
  async detail(character: string, id: string): Promise<Record<string, unknown>> {
    const before = this.reading, mine = this.reading = new AbortController(), made = this.folder(character, id, mine.signal);
    before?.abort();
    await made;
    return this.tool(['detail', '--library', this.library, '--character', character, `--action=${id}`, ...this.cacheArgs()], mine.signal);
  }

  private cacheArgs(): string[] {
    return [`--limit=${this.options.limitBytes()}`, ...this.options.playing().filter(isDance).map((id) => `--keep=${id}`)];
  }

  /** The folder of the song `id` baked for `character`, which counts as played now; null when it has none. */
  private cached(character: string, id: string): string | null {
    const { root, entries } = readCatalogDocument(this.options.catalog), entry = entries.find((e) => e.id === character);
    if (entry === undefined) return null;
    const song = join(root, 'mmd-library', 'cache', id);
    // Match dance_tool.bake_name's floor. Floats can round up, and bigint truncates pre-epoch times toward zero.
    const { mtimeMs, mtimeNs } = statSync(join(root, entry.package), { bigint: true });
    const stamp = mtimeNs % 1_000_000n < 0n ? mtimeMs - 1n : mtimeMs;
    const folder = join(song, `${character}@${stamp}.${BAKE}`);
    if (!existsSync(join(folder, 'dance.json'))) return null;
    const now = new Date();
    utimesSync(song, now, now);
    return folder;
  }

  /** At once for a song that is baked, else once it is. The bake ends when each one waiting for it has given up by its `signal`. */
  folder(character: string, id: string, signal: AbortSignal): string | Promise<string> {
    // A preview can wait for the character's library before reaching the dance.
    needDance(this.options);
    const found = this.cached(character, id);
    if (found !== null) return found;
    const bake = this.bake(character, id, false);
    bake.waiters += 1;
    this.tell();
    const left = () => {
      bake.waiters -= 1;
      if (bake.waiters === 0 && !bake.ahead) bake.stop.abort();
      this.tell();
    };
    signal.addEventListener('abort', left, { once: true });
    return bake.folder;
  }

  /** Bakes `id` before it is asked for, so that it starts without a wait; false once `stop` ended it. */
  async ahead(character: string, id: string): Promise<boolean> {
    let bake: Bake | null = null;
    try {
      if (this.cached(character, id) !== null) return true;
      bake = this.bake(character, id, true);
      await bake.folder;
    } catch (e) {
      if (bake?.stop.signal.aborted) return false;
      this.options.log(`dance ${id} not made ahead: ${errorText(e)}`);
      slip(e);
    }
    return true;
  }

  /** `ahead` for new songs, one at a time, each for the character on then; while there is none they wait for `resume`. */
  imported(character: () => string | null, ids: string[]): Promise<void> {
    this.her = character;
    this.coming.push(...ids);
    return this.resume();
  }

  /** She is on screen: makes the new songs that wait. */
  resume(): Promise<void> {
    return this.making ??= (async () => {
      for (let her = this.her(); this.coming.length > 0 && her !== null && danceOn(this.options); her = this.her()) {
        if (await this.ahead(her, this.coming[0]!)) this.coming.shift();
      }
    })().finally(() => { this.making = null; });
  }

  private bake(character: string, id: string, ahead: boolean): Bake {
    const key = `${character} ${id}`, running = this.bakes.get(key);
    if (running !== undefined && !running.stop.signal.aborted) return running;
    const stop = new AbortController();
    const bake: Bake = { id, fraction: 0, ahead, waiters: 0, stop, folder: this.tool(['bake', '--library', this.library, '--character', character,
      `--action=${id}`, ...this.cacheArgs(), ...(ahead ? ['--ahead'] : [])], stop.signal, (p) => {
      if (Math.abs(p.fraction - bake.fraction) < 0.01) return;
      bake.fraction = p.fraction;
      this.tell();
    }).then((line) => line.folder as string, (e: unknown) => {
      if (!stop.signal.aborted) this.changed();
      throw e;
    }).finally(() => {
      if (this.bakes.get(key) === bake) this.bakes.delete(key);
      this.tell();
    }) };
    this.bakes.set(key, bake);
    return bake;
  }

  private tell(): void {
    this.events.send([...this.bakes.values()].filter((b) => b.waiters > 0).map(({ id, fraction }) => ({ id, fraction })) satisfies MmdBake[]);
  }

  /** Deletes the songs played longest ago until the cache is under its limit. */
  async trim(): Promise<void> {
    if (existsSync(join(this.library, 'mmd-library', 'cache'))) await this.tool(['trim', '--library', this.library, ...this.cacheArgs()]);
  }

  /** She is hidden: nothing is made ahead. A song somebody waits for goes on. */
  hidden(): void {
    for (const b of this.bakes.values()) if (b.waiters === 0) b.stop.abort();
  }

  /** When Dance is switched off or the app quits. */
  stop(): void {
    this.coming = [];
    this.reading?.abort();
    for (const b of this.bakes.values()) b.stop.abort();
  }
}
