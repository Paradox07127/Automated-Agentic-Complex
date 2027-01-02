// `avatar.*` that map to one C3 message to the renderer, or read what it reported, the placement ops, and her look.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { ActionPlayed, ActionRow } from '../../common/c3.ts';
import { stageControlArg } from '../../common/play-control.ts';
import { isSpeed, mmdEntries, motionID, trimOf } from '../../common/character.ts';
import { danceChangeArg, dancePlayArg, savedDances, type SavedDances } from '../../common/dances.ts';
import { isKey, isObject } from '../../common/json.ts';
import { modValues, SETTING_ROWS } from '../../common/looks.ts';
import { chainRefused, chainRejected } from '../../common/motion-chain.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import type { EventSource } from '../../common/page.ts';
import { PlaylistPlayer, type Songs } from '../../common/playlist.ts';
import { PushSource } from '../../common/push.ts';
import { configStore } from '../config-store.ts';
import {
  ActionFailure, type ActionProgress, type HostLink, type MotionEdits,
} from '../renderer/link.ts';
import { isDance, needDance } from '../dances.ts';
import { playChain } from '../renderer/play-chain.ts';
import { currentCharacterOf } from '../wiring.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { changedShelf, danceUndo, type DanceShelf, type DancesChange, type DancesPlay, type DancesState, type DancesPlayResult, type DancesUndo } from '../../../../../protocol/ui-bridge/dances.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { slip } from '../log.ts';

/** Runs each call it gets after the one before it ended; a failure reaches only its own caller. */
export const inTurn = () => {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const task = last.then(run);
    last = task.catch(() => {});
    return task;
  };
};

/** What the ops need of the host link. */
export type AvatarHost = Pick<HostLink, 'hello' | 'hidden' | 'currentCharacter' | 'currentAppearance' | 'appearances'
  | 'dressed' | 'layers' | 'hiddenLayers' | 'lastStats' | 'lastPipeline' | 'stopSpeech' | 'actions' | 'playAction' | 'stopAction' | 'playListed'
  | 'saveMotionEdits' | 'saveSwitches' | 'playChain' | 'on' | 'controlAction' | 'actionProgress' | 'livePlays' | 'playWaits' | 'linked'>;

/** protocol.ts `ActionProgress`. */
const progressJson = (p: ActionProgress | null) => (p === null ? null : { id: p.id, tS: p.t, durationS: p.duration, paused: p.paused, rate: p.rate, shiftS: p.shift, part: p.part });
const SCALES = { min: 0.5, max: 2 };
/** A renderer without `actions`. */
const UNLISTED = () => i18n.t('appMain:shared.motionsUnsupported');
/** What the user changed of her motions, which agentd keeps. */
export const MOTION_EDITS = '/behavior/motion_edits';
/** The motions she made or took from a video, which agentd keeps. */
export const LIBRARY = '/motions/library';

/** The motion of LIBRARY that made `action` of her table (motion_import/generated.py names it `generated_…`); undefined for any
 *  other action. */
export async function libraryMotion(ctx: OpsContext, action: string): Promise<{ id: string; travels: boolean } | undefined> {
  if (!action.startsWith('generated_')) return undefined;
  const { status, body } = await ctx.agentd.json('GET', LIBRARY);
  if (status !== 200) throw new BridgeFailure('failed', agentdError(status, body).code);
  return (body!.motions as { id: string; travels: boolean; action: string | null }[]).find((m) => m.action === action);
}

/** MOTION_EDITS' answer (protocol/C6-agentd-api/schemas/behavior-motion-edits.json). */
interface MotionEditsReply extends MotionEdits {
  switches: Record<string, boolean>;
  adjusted: { kind: string; key: string; clip?: string; reason: string }[];
  motion_overrides: OpAnswer<'avatar.motionOverrides.get'>;
  chain_links: OpAnswer<'avatar.motionChain.apply'>;
  clips: Record<string, string[]>;
  durations: Record<string, number>;
  titles: Record<string, string>;
}
const OFFLINE = () => new BridgeFailure('offline', 'agentd is unreachable');
/** Said when the character a page meant is no longer the current one. */
const CHANGED = () => i18n.t('appMain:shared.changed');

/** How long a dance that a restart cut waits for her: a renderer that does not come in that time is not coming for it. */
const RESTART_MS = 60_000;

class PlaylistHost {
  readonly player: PlaylistPlayer;
  readonly events = new PushSource('dances', { replay: false });
  private readonly ctx: OpsContext;
  private character: string | null;
  /** A newer start, stop, play of its own or lost character wins while the library loads. */
  private starts = 0;
  /** A start of the queue has yet to send its first dance: `left` is for that show. */
  private opening = false;
  /** Changes of the queue asked for while a play loads the library, for the queue it brings; null while none loads. */
  private waiting: (() => void)[] | null = null;
  /** The start that her lost renderer or another character ended. */
  private missed: number | null = null;
  /** The dance counted in before it is sent, and the ones put next meanwhile. */
  private counted: { id: string; at: number; next: string[]; over: (go: boolean) => void } | null = null;
  /** Her renderer was asked to end for a restart; `at`: where she is in the user's dance on stage. */
  private ending: { at: ActionProgress | null } | null = null;
  /** What goes on once she is back after a restart: `alone`, a dance that is not the queue's, else the play the player holds. `alone`
   *  stays after it is `sent` until she says where she is in it, for another restart before that. */
  private cut: { alone: ActionProgress | null; sent: boolean; over: NodeJS.Timeout } | null = null;
  /** The play on stage that the user stopped last: her progress of it goes on until her answer. */
  private stopped: string | null = null;
  /** `DancesState.library`. */
  private library = 0;
  /** Reads of the changed library: the latest counts. */
  reads = 0;

  constructor(ctx: OpsContext) {
    this.ctx = ctx;
    const link = ctx.avatar;
    this.character = link.currentCharacter;
    const player = this.player = new PlaylistPlayer({
      send: (id, speed, loop, from) => {
        try {
          return link.playListed(this.character!, id, speed, loop, from);
        } catch (e) {
          // Its files are read at once, and can be gone.
          this.ctx.log(`dances: ${id} not sent: ${errorText(e)}`);
          slip(e);
          return null;
        }
      },
      stop: (playId) => link.stopAction(playId),
      yields: (playId) => link.playWaits(playId),
      ahead: (id) => void ctx.dances!.ahead(link.dressed(this.character!), id),
      started: (id, part) => {
        this.played(id);
        if (part) this.repeat(part);
      },
      changed: () => this.changed(),
    });
    link.on((e) => {
      if (e.kind === 'restarting') {
        this.cut?.over.refresh();
        if (link.hello !== null) this.ending = { at: this.ofUser(link.actionProgress) };
      }
      if (e.kind === 'hidden') {
        this.ending = null;
        if (this.cut) this.begin();
      }
      if (e.kind === 'lost') this.lost();
      if (e.kind === 'character') this.follow();
      if (e.kind === 'character' && this.cut) {
        if (e.event.kind === 'failed') this.begin();
        else if (!this.cut.sent) void this.goOn();
      }
      if (e.kind === 'actionProgress' && e.progress) {
        if (this.ending) this.ending.at = this.ofUser(e.progress);
        else if (this.cut) this.begin();
      }
      if (e.kind === 'actionProgress' && e.progress) {
        // The end of a part the user repeats is none of the dance.
        if (e.progress.part) player.sought();
        else player.progress(e.progress.playId, e.progress.t, e.progress.duration);
      }
      if (e.kind !== 'message' || e.message.type !== 'action_played') return;
      this.follow();
      const played = e.message as ActionPlayed;
      player.received(played);
      if (played.phase !== 'started' && this.ending?.at?.playId === played.play_id) this.ending.at = null;
      const alone = this.cut?.sent ? this.cut.alone : null;
      if (played.id !== alone?.id) return;
      if (played.phase !== 'started') return void this.begin();
      if (alone.part) this.repeat(alone.part);
    });
  }

  /** Gives up the start under way; the new one is under way while `under` says so. `opening`: it starts the queue, and ends with `opened`. */
  begin(opening = false): number {
    const { cut } = this;
    this.cut = null;
    this.giveUp(opening);
    if (cut) {
      clearTimeout(cut.over);
      if (!cut.sent) this.player.end();
      this.changed();
    }
    return this.starts;
  }

  private giveUp(opening = false): void {
    const { counted, waiting } = this, dropped = this.opening && !opening;
    this.starts += 1;
    this.counted = null;
    this.opening = opening;
    this.waiting = opening ? [] : null;
    counted?.over(false);
    if (dropped) this.dropLimit();
    waiting?.forEach((run) => run());
  }

  /** The play `ticket` has its queue, or came to nothing. */
  loaded(ticket: number): void {
    if (!this.under(ticket)) return;
    const { waiting } = this;
    this.waiting = null;
    waiting?.forEach((run) => run());
  }

  /** Why the play `ticket`, no longer under way, did not start. */
  ended(ticket: number): DancesPlayResult { return { ok: false, reason: this.missed === ticket ? 'not_started' : 'called_off' }; }

  /** The start `ticket` of the queue has sent its first dance or come to nothing. */
  opened(ticket: number): void {
    if (!this.under(ticket)) return;
    this.opening = false;
    this.dropLimit();
  }

  /** No limit is left to the next show by one that never came on stage. */
  private dropLimit(): void {
    if (this.player.current !== null || this.player.left === null) return;
    this.player.left = null;
    this.changed();
  }

  /** `p` when it is of a dance the user has her do. Another program hears that its dance ended with the restart: sent again, no stop of
   *  that program would reach it. */
  private ofUser(p: ActionProgress | null): ActionProgress | null { return p && isDance(p.id) && !this.ctx.programDance?.(p.playId) ? p : null; }

  private lost(): void {
    const { ending, cut } = this;
    this.ending = null;
    this.missed = this.starts;
    this.giveUp();
    this.character = this.ctx.avatar.currentCharacter;
    if (ending) this.keep(ending.at);
    // A renderer that ends on its own in the dance sent again could do so each time.
    else if (cut?.sent) this.begin();
    if (!this.waits) this.player.end();
  }

  private keep(at: ActionProgress | null): void {
    const { player, cut } = this;
    if (player.playId === this.stopped) player.end();
    let alone: ActionProgress | null = null;
    if (player.current !== null) player.hold(at?.playId === player.playId ? { at: at.t, paused: at.paused, rate: at.rate, part: at.part } : null);
    else {
      alone = at?.playId === this.stopped ? null : at ?? cut?.alone ?? null;
      if (alone === null) return;
    }
    clearTimeout(cut?.over);
    this.cut = { alone, sent: false, over: setTimeout(() => this.begin(), RESTART_MS) };
    this.changed();
  }

  private repeat(part: [number, number]): void { this.ctx.avatar.controlAction({ op: 'loop', part }).catch(this.failed('loop')); }

  private failed(what: string) { return (e: unknown): void => this.ctx.log(`dances: ${what} after a restart: ${errorText(e)}`); }

  private async goOn(): Promise<void> {
    const cut = this.cut!, { alone } = cut, character = this.character!, { player } = this;
    const songs = await this.songs(character).catch(this.failed('library'));
    if (this.cut !== cut || cut.sent) return;
    if (!songs?.has(alone?.id ?? player.current!)) return void this.begin();
    if (alone) {
      cut.sent = true;
      return void this.ctx.avatar.playAction(character, alone.id, alone.rate, false, { at: alone.t, paused: alone.paused }).catch((e: unknown) => {
        this.failed('play')(e);
        if (this.cut === cut) this.begin();
      });
    }
    clearTimeout(cut.over);
    this.cut = null;
    player.goOn(this.seen(), songs);
  }

  /** A dance that a restart cut waits for her to come back. */
  get waits(): boolean { return this.cut !== null && !this.cut.sent; }
  get started(): number { return this.starts; }
  under(start: number): boolean { return this.starts === start; }
  get counting(): { id: string; at: number } | null { return this.counted && { id: this.counted.id, at: this.counted.at }; }

  /** Counts `id` in and starts the queue with it, as the queue and the library are by then. What comes of it shows in the state. */
  async countIn(character: string, id: string, seconds: number, resume: boolean, onRefused?: (reason: 'empty' | 'not_started') => void): Promise<void> {
    const ticket = this.starts;
    let timer: ReturnType<typeof setTimeout>;
    const go = await new Promise<boolean>((over) => {
      this.counted = { id, at: Date.now() + seconds * 1000, next: [], over };
      timer = setTimeout(over, seconds * 1000, true);
      this.changed();
    });
    clearTimeout(timer!);
    const songs = go ? await this.songs(character).catch((e: unknown) => {
      this.ctx.log(`dances: library not read: ${errorText(e)}`);
      return null;
    }) : null;
    if (this.under(ticket)) {
      const { id: first, next } = this.counted!, state = this.seen();
      this.counted = null;
      const played = songs ? this.player.start(state, songs, first, resume) : { ok: false, reason: 'not_started' } as const;
      if (!played.ok) {
        this.player.refused = { id: first, reason: played.reason };
        if (played.reason !== 'called_off') onRefused?.(played.reason);
      }
      else if (next.length > 0) this.player.edit(state, next, songs!, true);
      this.opened(ticket);
    }
    this.changed();
  }

  private changed(): void {
    this.tell();
    this.ctx.queueChanged?.();
  }

  libraryChanged(): void {
    this.library += 1;
    this.tell();
  }

  follow(): void {
    const current = this.ctx.avatar.currentCharacter;
    if (current === this.character) return;
    this.missed = this.starts;
    this.begin();
    this.character = current;
    this.player.end();
  }

  state({ shelf, played } = savedDances(configStore.readStrict(this.ctx.config.path))): DancesState {
    const { now, resume, current, left, sides, refused } = this.player;
    const waiting = this.counted?.id ?? this.cut?.alone?.id ?? null;
    return { ...shelf, played, now, resume: this.cut === null && resume && shelf.queue.includes(resume) ? resume : null, coming: now === null ? waiting ?? current : null,
      startsAt: this.counted?.at ?? null, left, sides, refused, library: this.library };
  }

  /** A renderer receipt cannot reject a page call. Keep the show going if its history cannot be written. */
  played(id: string): void {
    try {
      configStore.update(this.ctx.config.path, (config) => {
        const { played } = savedDances(config);
        return { ...config, dance_lists: { ...asObject(config.dance_lists), played: { ...played, [id]: Date.now() } } };
      });
    } catch (e) {
      this.ctx.log(`dances: play time not saved: ${errorText(e)}`);
    }
    this.tell();
  }

  /** `state`, by what the file last held where it cannot be read. */
  seen(): DancesState { return this.state(savedDances(configStore.peek(this.ctx.config.path) ?? {})); }

  tell(): void { this.events.send(this.seen()); }

  /** `change`, once the play that loads the library has its queue when it is one of the queue. */
  async asked(change: DancesChange): Promise<DancesUndo | null> {
    const { waiting } = this, place = 'to' in change ? change.to : 'in' in change ? change.in : 'from' in change ? change.from : null;
    if (!waiting || (place !== 'queue' && change.op !== 'next' && change.op !== 'undo')) return this.change(change);
    return new Promise((done) => waiting.push(() => done((async () => this.change(change))())));
  }

  change(change: DancesChange): DancesUndo | null {
    let saved: SavedDances, before: DanceShelf, queueChanged = false;
    configStore.update(this.ctx.config.path, (config) => {
      const { shelf, played } = savedDances(config);
      const result = changedShelf(shelf, change, this.player.current ?? this.counted?.id ?? null, change.op === 'next' ? this.player.following(change.ids) : null);
      saved = { shelf: result, played };
      before = shelf;
      if (result === shelf) return null;
      queueChanged = result.queue !== shelf.queue || result.loop !== shelf.loop;
      const { queue: items, from, loop, speed, countIn, favorites, lists, looks, views } = result;
      return { ...config, motion_playlist: { items, from, loop, speed, count_in: countIn }, dance_lists: { favorites, lists, played, looks, views } };
    });
    if (change.op === 'left') this.player.left = change.count;
    if (change.op === 'speed') this.player.setSpeed(change.speed);
    if (change.op === 'look') this.ctx.danceLookChanged?.();
    if (change.op === 'view') this.viewChanged(change.id).catch((e: unknown) => this.ctx.log(`dances: the view of ${change.id} not changed: ${errorText(e)}`));
    if (queueChanged || change.op === 'next') {
      this.player.edit(saved!.shelf, change.op === 'next' ? change.ids : undefined, undefined, change.op === 'undo' || change.op === 'replace');
      if (this.counted) {
        const { shelf } = saved!, kept: Songs = new Map(shelf.queue.map((id) => [id, null]));
        // Taken out, it leaves its place to the one after it.
        const first = this.player.first({ ...shelf, queue: before!.queue }, kept, this.counted.id);
        if (first === undefined) this.begin();
        else this.counted.id = first;
        if (change.op === 'next') this.counted?.next.push(...change.ids);
      }
      this.ctx.queueChanged?.();
    }
    this.events.send(this.state(saved!));
    return danceUndo(before!, saved!.shelf);
  }

  /** The place kept for the dance `id` changed: she is seen from it at once, unless through the camera the dance has. */
  private async viewChanged(id: string): Promise<void> {
    if (this.ctx.avatar.actionProgress?.id !== id) return;
    const dance = mmdEntries(await this.ctx.dances!.list()).find((e) => e.id === id);
    if (!dance?.hasCamera || !dance.useCamera) seeFromKept(this.ctx, id);
  }

  /** What she can play of the library, for a start: read again when it changed meanwhile. */
  async songs(character: string): Promise<Songs> {
    const { library } = this, songs = await this.readSongs(character);
    return library === this.library ? songs : this.songs(character);
  }

  async readSongs(character: string): Promise<Songs> {
    const { entries } = await this.ctx.dances!.list() as { entries: { id: string; trim: [number, number] | null; failed: Record<string, string> }[] };
    const body = this.ctx.avatar.dressed(character);
    return new Map(entries.filter((e) => e.failed[body] === undefined).map((e) => [e.id, trimOf(e.trim)]));
  }

  /** Also gives up a start that still loads the library. */
  skip(by: -1 | 1): boolean {
    const sent = this.player.skip(by);
    if (sent) this.begin();
    return sent;
  }

  /** The stage's play is being stopped, unless a newer one waits, which a stop gives up instead. */
  stopping(): void {
    const { livePlays } = this.ctx.avatar;
    if (livePlays.length === 1) this.stopped = livePlays[0]!.playId;
  }

  stop(): void {
    this.begin();
    this.stopped = this.ctx.avatar.livePlays[0]?.playId ?? null;
    this.player.stop();
  }
}

/** The dance `id`, while she does it on the desktop, is seen from the place kept for it, or from the front. */
export function seeFromKept(ctx: OpsContext, id: string): void {
  if (ctx.avatar.actionProgress?.id !== id) return;
  const { views } = savedDances(configStore.peek(ctx.config.path) ?? {}).shelf;
  ctx.avatar.controlAction({ op: 'view', view: views[id] ?? null }).catch((e: unknown) => ctx.log(`dances: the view of ${id} not changed: ${errorText(e)}`));
}

const playlistHosts = new WeakMap<AvatarHost, PlaylistHost>();

function playlistOf(ctx: OpsContext): PlaylistHost {
  const host = playlistHosts.get(ctx.avatar);
  if (host) {
    host.follow();
    return host;
  }
  const made = new PlaylistHost(ctx);
  playlistHosts.set(ctx.avatar, made);
  return made;
}

/** Imports, removals and failed bakes can change which songs of a running queue she can play. */
export async function danceLibraryChanged(ctx: OpsContext): Promise<void> {
  const host = playlistHosts.get(ctx.avatar), character = ctx.avatar.currentCharacter;
  host?.libraryChanged();
  if (!host || host.player.current === null || character === null) return;
  const ticket = host.started, read = ++host.reads;
  const songs = await host.readSongs(character);
  if (!host.under(ticket) || read !== host.reads || host.player.current === null) return;
  host.player.edit(host.seen(), undefined, songs);
  host.tell();
}

/** Which dances of the queue are beside the one it plays; none for a dance played alone. */
export const playlistSides = (ctx: OpsContext): DancesState['sides'] => playlistOf(ctx).player.sides;

/** The dance counted in on the desktop, and when it begins. */
export const countedIn = (ctx: OpsContext): { id: string; at: number } | null => playlistOf(ctx).counting;

/** A stop while the queue's next dance is still being made ends the queue and the dance on stage: true then. */
export function stopMaking(ctx: OpsContext): boolean {
  const host = playlistHosts.get(ctx.avatar);
  if (!host) return false;
  const waited = host.counting !== null || host.waits;
  host.begin();
  if (waited) return true;
  if (host.player.current === null || host.player.now !== null) {
    host.stopping();
    return false;
  }
  endDances(ctx);
  return true;
}

/** Stops the queue and a dance the user played, shown or under a newer motion; other motions keep playing. */
function endDances(ctx: OpsContext): void {
  const link = ctx.avatar;
  playlistHosts.get(link)?.stop();
  for (const p of link.livePlays) if (isDance(p.id)) link.stopAction(p.playId);
}

/** endDances, where no one waits for its failure. */
export function stopDances(ctx: OpsContext): void {
  try {
    endDances(ctx);
  } catch (e) {
    ctx.log(`dances: stop_action not sent: ${errorText(e)}`);
    slip(e);
  }
}

/** The desktop play panel's rule: move motions and ones lacking assets do not play alone. */
const playsAlone = (a: ActionRow): boolean => a.missing === null && a.section !== 'move';

const danceRefusal = (reason: 'empty' | 'not_started'): string =>
  i18n.t(reason === 'empty' ? 'appMain:desktop.danceNone' : 'appMain:desktop.danceNoAnswer');

async function playDances(ctx: OpsContext, o: DancesPlay, notify = false): Promise<DancesPlayResult> {
  needDance(ctx);
  const host = playlistOf(ctx), ticket = host.begin(true);
  try {
    return await openShow(ctx, host, ticket, o, notify);
  } finally {
    host.loaded(ticket);
    if (!host.counting) host.opened(ticket);
  }
}

async function openShow(ctx: OpsContext, host: PlaylistHost, ticket: number, o: DancesPlay, notify: boolean): Promise<DancesPlayResult> {
  const replace = () => { if ('ids' in o && o.ids) host.change({ op: 'replace', queue: o.ids, from: o.from ?? null }); };
  const character = ctx.avatar.currentCharacter, notStarted = { ok: false, reason: 'not_started' } as const;
  if (character === null || ctx.avatar.hello === null || !ctx.dances) {
    replace();
    return notStarted;
  }
  let songs: Songs;
  try {
    songs = await host.songs(character);
  } catch (e) {
    ctx.log(`dances: library not read: ${errorText(e)}`);
    slip(e);
    return notStarted;
  }
  host.follow();
  if (!host.under(ticket)) return host.ended(ticket);
  // Before this, the dance on stage could go on into the new queue.
  replace();
  const state = host.state(), resume = 'resume' in o;
  const start = resume ? state.resume : o.start;
  if (start === null) return { ok: false, reason: 'empty' };
  const { countIn } = state, on = ctx.avatar.actionProgress;
  if (countIn > 0 && host.player.current === null && !(on && isDance(on.id))) {
    const first = host.player.first(state, songs, start);
    if (first === undefined) return { ok: false, reason: 'empty' };
    void ctx.dances.ahead(ctx.avatar.dressed(character), first);
    void host.countIn(character, first, countIn, resume, notify ? (reason) => ctx.notice?.(danceRefusal(reason)) : undefined);
    return { ok: true };
  }
  return host.player.start(state, songs, start, resume);
}

/** What a dance hot key does with the desktop's dance; with none on stage, `toggle` goes on with the queue or starts it, but leaves one
 *  counted in, made or just sent alone, as the dance page's play key does. */
export async function danceKey(ctx: OpsContext, what: 'toggle' | 'next' | 'previous' | 'stop'): Promise<void> {
  needDance(ctx);
  const on = ctx.avatar.actionProgress;
  if (what === 'stop') return endDances(ctx);
  if (what !== 'toggle') return void playlistOf(ctx).skip(what === 'next' ? 1 : -1);
  if (on && isDance(on.id)) return void await ctx.avatar.controlAction({ op: on.paused ? 'resume' : 'pause' });
  const host = playlistOf(ctx);
  if (host.counting || host.waits || host.player.current !== null || ctx.avatar.livePlays.some((p) => isDance(p.id))) return;
  const resumed = host.state().resume !== null;
  const played = await playDances(ctx, resumed ? { resume: true } : { ids: undefined, from: null, start: undefined }, true);
  if (!played.ok && played.reason !== 'called_off') throw new BridgeFailure('failed', danceRefusal(played.reason));
}

export function avatarOps(ctx: OpsContext): PageOps {
  const { avatar: link, looks, placement } = ctx;
  const current = (): string => {
    const id = link.currentCharacter;
    if (id === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
    return id;
  };
  const bridged = async <T>(run: () => Promise<T>, action?: string): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof ActionFailure)) throw e;
      if (e.code === 'stopped' && action && isDance(action)) needDance(ctx);
      throw new BridgeFailure(e.code, e.message, e);
    }
  };
  const switchTurn = inTurn(), weaponTurn = inTurn();
  const statsSource: EventSource = {
    subscribe: (onEvent) => {
      const push = (s: AvatarHost['lastStats']) => {
        const sample = s && { at: s.at, fps: s.fps, target_fps: s.target_fps, p95_ms: s.frame_ms_p95, render_scale: s.render_scale };
        onEvent({ event: 'stats', id: null, data: JSON.stringify(sample) });
      };
      push(link.lastStats);
      return link.on((e) => {
        if (e.kind === 'lost') push(null);
        else if (e.kind === 'message' && e.message.type === 'stats') push(link.lastStats);
      });
    },
  };
  // The play as it stands, then each of the link's changes.
  const progressSource: EventSource = {
    subscribe: (onEvent) => {
      const push = (p: ActionProgress | null) => onEvent({ event: 'actionProgress', id: null, data: JSON.stringify(progressJson(p)) });
      if (link.actionProgress) push(link.actionProgress);
      return link.on((e) => { if (e.kind === 'actionProgress') push(e.progress); });
    },
  };
  /** `link` alone still names the one shown last after a switch made while her renderer is off. */
  const characterId = (): string | null => currentCharacterOf(ctx.switcher, link, ctx.library.launched);
  const characterOrFail = (): string => {
    const id = characterId();
    if (id === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
    return id;
  };
  /** The character a page names (1–64 bytes); `invalid_args` otherwise. */
  const characterArg = (v: unknown): string => {
    const id = motionID(v);
    if (id === null) throw new BridgeFailure('invalid_args', 'character id');
    return id;
  };
  /** `character_changed` unless `expected` is `id`. */
  const sameCharacter = (expected: string, id: string): string => {
    if (id !== expected) throw new BridgeFailure('character_changed', CHANGED());
    return id;
  };

  /** GET her motion edits, or PUT `change` of them and send the renderer what it plays by. */
  const motionEdits = async (character: string, change?: Record<string, unknown>): Promise<MotionEditsReply> => {
    const { status, body } = await (change ? ctx.agentd.json('PUT', MOTION_EDITS, { character_id: character, ...change })
      : ctx.agentd.json('GET', `${MOTION_EDITS}?character_id=${encodeURIComponent(character)}`)).catch(() => { throw OFFLINE(); });
    if (status !== 200) {
      const e = agentdError(status, body);
      if (e.code === 'not_stored') throw new BridgeFailure('failed', i18n.t('appMain:avatar.motionsNotStored'));
      throw new BridgeFailure(e.code, e.detail ?? '');
    }
    const reply = body as unknown as MotionEditsReply;
    if (change) link.saveMotionEdits(character, reply);
    return reply;
  };

  /** Has agentd take her along the way of `action`, once at 1×. False for one that does not walk, or without agentd: it plays on the spot. */
  const walked = async (action: string): Promise<boolean> => {
    const own = await libraryMotion(ctx, action).catch(() => undefined);
    if (!own?.travels) return false;
    const { status, body } = await ctx.agentd.json('POST', `${LIBRARY}/${encodeURIComponent(own.id)}/play`);
    if (status !== 200 || body?.accepted !== true) throw new BridgeFailure(String(body?.reason ?? agentdError(status, body).code), '');
    return true;
  };

  return {
    'avatar.details': () => ({ suspended: link.lastPipeline?.suspended ?? null }),
    'avatar.setVisible': ([visible]) => {
      if (typeof visible !== 'boolean') throw new BridgeFailure('invalid_args', 'visible');
      ctx.setAvatarHidden(!visible);
      return null;
    },
    'avatar.setScale': async ([scale]) => {
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < SCALES.min || scale > SCALES.max) {
        throw new BridgeFailure('invalid_args', 'scale 0.5...2.0');
      }
      if (!await placement.setScale(scale)) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
      return null;
    },
    'avatar.setGround': async ([ground]) => {
      if (typeof ground !== 'number' || !Number.isFinite(ground)) throw new BridgeFailure('invalid_args', 'ground: finite points, kept within her line\'s limits');
      const result = await placement.setGround(ground);
      if (result === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
      if (result === 'failed') throw new BridgeFailure('failed', i18n.t('appMain:avatar.groundFailed'));
      return null;
    },
    'avatar.keepClearOfMain': ([on]) => {
      if (typeof on !== 'boolean') throw new BridgeFailure('invalid_args', 'on');
      placement.keepClearOfMain(on);
      return null;
    },
    'avatar.stopSpeech': () => {
      if (!link.stopSpeech()) throw new BridgeFailure('failed', i18n.t('appMain:shared.notConnected'));
      return null;
    },
    'avatar.actions': () => bridged(async () => {
      const character = current(), table = await link.actions(character);
      const own = await motionEdits(character).catch(() => null);
      const switches = { ...table.switches, ...own?.switches };
      return table.actions.filter((a) => !Object.hasOwn(SETTING_ROWS, a.id)).map((a) => {
        const row: OpAnswer<'avatar.actions'>[number] = { id: a.id, label: own?.titles[a.id] ?? a.name, enabled: switches[a.id] ?? a.default_enabled ?? true, section: a.section,
          trigger: a.trigger === '' ? null : a.trigger, durationS: own?.durations[a.id] ?? a.duration,
          missingReason: a.missing, playable: playsAlone(a) };
        if (a.missing !== null) row.missing = true;
        if (a.required_reason !== null) row.requiredReason = a.required_reason;
        if (a.media !== undefined) row.media = a.media;
        const clips = own?.clips[a.id];
        if (clips?.length) row.clips = clips;
        return row;
      });
    }),
    'avatar.playAction': ([id, speed, options]) => {
      const o = options ?? null;
      const loop = isObject(o) ? o.loop ?? false : false;
      if (typeof id !== 'string' || id === '' || !isSpeed(speed)
        || (o !== null && !isObject(o)) || typeof loop !== 'boolean') {
        throw new BridgeFailure('invalid_args', 'action id, speed 0.25–2, and {loop?}');
      }
      return bridged(async () => {
        if (isDance(id)) needDance(ctx);
        const host = playlistHosts.get(link);
        host?.begin();
        if (!isDance(id) && !loop && speed === 1 && await walked(id)) return null;
        await link.playAction(current(), id, speed, loop);
        if (isDance(id)) playlistOf(ctx).played(id);
        return null;
      }, id);
    },
    'avatar.stopAction': () => bridged(async () => {
      if (!stopMaking(ctx)) link.stopAction();
      return null;
    }),
    'avatar.controlAction': ([value]) => {
      const control = stageControlArg(value);
      return bridged(async () => {
        const done = link.controlAction(control);
        await (control.op === 'seek' ? playlistHosts.get(link)?.player.seek(done) ?? done : done);
        return null;
      });
    },
    'avatar.onActionProgress': watch('avatar.onActionProgress', progressSource),
    'avatar.setAppearance': ([id]) => {
      if (typeof id !== 'string' || id === '') throw new BridgeFailure('invalid_args', 'appearance id');
      return bridged(async () => {
        await looks.setAppearance(id);
        return null;
      });
    },
    'avatar.setWeapon': ([of, shown]) => {
      const expected = characterArg(of);
      if (typeof shown !== 'boolean') throw new BridgeFailure('invalid_args', 'shown: boolean');
      // The renderer takes one change at a time.
      return weaponTurn(() => bridged(async () => {
        sameCharacter(expected, current());
        await looks.setWeapon(shown);
        return null;
      }));
    },
    'avatar.setActionSwitches': ([of, raw]) => {
      const expected = characterArg(of);
      if (!isObject(raw) || !Object.values(raw).every((v) => typeof v === 'boolean')) {
        throw new BridgeFailure('invalid_args', 'switches');
      }
      const changes = raw as Record<string, boolean>;
      // Each save waits for the one before it, so she gets the table agentd answered last.
      return switchTurn(async () => {
        const character = sameCharacter(expected, current());
        const { switches, adjusted } = await motionEdits(character, { switches: changes });
        return { switches, adjusted: adjusted.map(({ key, reason }) => ({ id: key, reason })) as OpAnswer<'avatar.setActionSwitches'>['adjusted'] };
      });
    },
    'avatar.putOn': () => bridged(async () => {
      await looks.putOn();
      return null;
    }),
    'avatar.modSettings.get': ([o]) => {
      const character = asObject(o)?.character;
      if (typeof character !== 'string' || character === '') throw new BridgeFailure('invalid_args', '{character}');
      return { appearances: looks.modSettings(character) };
    },
    'avatar.modSettings.set': ([o]) => {
      const r = asObject(o) ?? {};
      const appearance = motionID(r.appearance), values = modValues(r.values);
      if (typeof r.character !== 'string' || r.character === '' || appearance === null || values === null) {
        throw new BridgeFailure('invalid_args', '{character, appearance of 1–64 bytes, values: ≤64 switch ids → 0–255}');
      }
      return bridged(async () => {
        const receipt = await looks.saveModSettings(r.character as string, appearance, values);
        return { values: receipt.values, adjusted: receipt.adjusted };
      });
    },
    'avatar.motionOverrides.get': async ([of]) => (await motionEdits(sameCharacter(characterArg(of), characterOrFail()))).motion_overrides,
    'avatar.motionOverrides.set': async ([of, packageKey, value]) => {
      const { adjusted } = await motionEdits(sameCharacter(characterArg(of), characterOrFail()), { motion_overrides: { package_key: packageKey, ...asObject(value) } });
      return { adjusted: adjusted as OpAnswer<'avatar.motionOverrides.set'>['adjusted'] };
    },
    'avatar.playChain': async ([of, start]) => {
      const expected = characterArg(of);
      if (!isKey(start)) throw new BridgeFailure('invalid_args', 'start: a chain key of 1–128 bytes');
      const character = sameCharacter(expected, characterOrFail());
      playlistHosts.get(link)?.begin();
      // motion_import/generated.py names the clip of the action `generated_…` `imported_generated_…`.
      if (start.startsWith('imported_') && await walked(start.slice('imported_'.length))) return null;
      await link.linked().catch(() => { throw new BridgeFailure('failed', i18n.t('appMain:shared.disconnected')); });
      if (link.hello?.capabilities.includes('actions') !== true) throw new BridgeFailure('not_implemented', UNLISTED());
      // Answers once she reports the play started; an `ack` error ends it at once.
      const end = await playChain(link, character, start);
      switch (end.kind) {
        case 'unsent': throw new BridgeFailure('not_implemented', UNLISTED());
        case 'timeout': throw new BridgeFailure('failed', i18n.t('appMain:shared.timeout'));
        case 'lost': throw new BridgeFailure('failed', i18n.t('appMain:shared.disconnected'));
        case 'refused': throw chainRefused(end.reason);
      }
      if (end.played.phase === 'rejected') throw chainRejected(end.played.reason ?? '');
      return null;
    },
    'avatar.motionChain.apply': async ([proposal]) => {
      const p = asObject(proposal) ?? {};
      const character = sameCharacter(characterArg(p.character), characterOrFail());
      return (await motionEdits(character, { chain: { package_key: p.package_key, links: p.links, edits: p.edits } })).chain_links;
    },
    'dances.get': () => playlistOf(ctx).state(),
    'dances.onChange': watch('dances.onChange', {
      subscribe: (onEvent) => {
        const host = playlistOf(ctx);
        onEvent({ event: 'dances', id: null, data: JSON.stringify(host.state()) });
        return host.events.subscribe(onEvent);
      },
    }),
    'dances.change': ([value]) => playlistOf(ctx).asked(danceChangeArg(value)),
    'dances.play': ([value]) => playDances(ctx, dancePlayArg(value), ctx.surface === 'stack'),
    'dances.stop': () => bridged(async () => endDances(ctx)),
    'dances.skip': ([by]) => {
      if (by !== 1 && by !== -1) throw new BridgeFailure('invalid_args', '1 or -1');
      needDance(ctx);
      return playlistOf(ctx).skip(by);
    },
    'avatar.onStats': watch('avatar.onStats', statsSource),
  };
}
