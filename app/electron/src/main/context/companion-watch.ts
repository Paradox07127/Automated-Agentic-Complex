// 一起看: the windows the user can pick for her to watch with them and, while agentd has one, whether it still shows and small pictures of it.
import type { NativeImage } from 'electron';
import type { WatchSees, WatchState, WatchWindow } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { C12Window } from '../../common/ops.generated.ts';
import type { AttentionSample, BlacklistRules } from '../../common/attention.ts';
import { captureBlockReason } from '../../common/capture-rules.ts';
import type { StreamEvent } from '../../common/page.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import { type AgentdReply, decodeWindows, windowNow } from '../../common/screen-context.ts';
import { grayOf, type Images, momentOf, together, wholeOf, wordsOf } from './moments.ts';
import type { WindowReader } from './window-read.ts';

interface WatchPorts {
  helper: HelperPort;
  blacklist(): BlacklistRules;
  ownPids(): readonly number[];
  /** The last attention beat's front window. */
  front(): AttentionSample['front'];
  alive(pid: number): boolean;
  reader: Pick<WindowReader, 'picture' | 'refusal'>;
  images: Images;
  /** When the capture indicator was last read without a capture of ours lighting it, as `now`; null where it cannot be read. */
  indicatorRead(): number | null;
  /** She is hidden or 免打扰 is on: agentd ends the watch then, and until its word comes nothing is read or sent. */
  paused(): boolean;
  /** Status 0 when agentd could not be reached. */
  agentd(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<AgentdReply>;
  /** Milliseconds. */
  now(): number;
  after(ms: number, fn: () => void): () => void;
  changed(): void;
}

const LOOK_MS = 1000;
/** How long its program has another window in front instead before the picked one counts as closed. */
const CLOSED_MS = 5000;
/** No side of a window to look at is shorter. */
const MIN_SIDE = 80;
/** An ordinary window's, and that of one macOS keeps on top, as a small player. */
const LAYERS: readonly number[] = [0, 3];
/** How many moments are kept: at one a second they reach further back than the longest time between two looks (LATEST in viewer.py). */
const KEPT = 64;
/** Our captures keep the capture indicator lit, which tells whether the user records or shares the screen: after so long they stop until it was
 *  read, or for so long at most. */
const INDICATOR_AFTER_MS = 60_000, INDICATOR_WAIT_MS = 10_000;
/** So many pictures in a row fail before the pages say so: one or two may pass in a moment. */
const MISSED_SAID = 3;
const NONE: WatchState = { watch: null, ended: null };

export class CompanionWatch {
  state = NONE;
  private readonly ports: WatchPorts;
  private on = false;
  /** +1 at each read of agentd's state and at each state taken: a read answers only while it is the newest. */
  private turn = 0;
  private cancel: (() => void) | null = null;
  private told: string | null = null;
  private closedSince: number | null = null;
  private seq = 0;
  /** The last moments by seq. Another map once the window may not be read: what was taken before that is not sent after it. */
  private moments = new Map<number, NativeImage>();
  private reading = false;
  /** The system lets no picture of the window be taken. */
  private denied = false;
  /** Looks in a row that gave no picture though the window did not go away. */
  private missed = 0;

  constructor(ports: WatchPorts) {
    this.ports = ports;
  }

  /** agentd runs with the plug-in. */
  agentd(on: boolean): void {
    this.on = on;
    if (on) void this.load();
    else this.take(NONE);
  }

  /** Every `/feed` event. */
  receive(e: StreamEvent): void {
    if (this.on && ['watch_state', 'gap', 'reset'].includes(e.event)) void this.load();
  }

  /** What the user can pick, front to back; null when the windows could not be read. */
  async windows(): Promise<WatchWindow[] | null> {
    const listed = await this.list();
    return listed && decodeWindows({ windows: listed.filter((w) => LAYERS.includes(w.layer ?? 0)) }).flatMap((w) => this.pickable(w)
      ? [{ window_id: w.windowId, pid: w.pid, app: w.appName!, bundle_id: w.appId!, title: w.title }] : []);
  }

  private async load(): Promise<void> {
    const mine = ++this.turn;
    const reply = await this.ports.agentd('GET', '/watch/state');
    if (mine !== this.turn) return;
    if (reply.status === 200) this.take(reply.body as unknown as WatchState);
    // It or what it needs is off: `agentd` is told when that changes.
    else if (reply.body?.error === 'plugin_off') this.take(NONE);
    else this.ports.after(LOOK_MS, () => { if (mine === this.turn) void this.load(); });
  }

  private take(state: WatchState): void {
    this.turn++;
    const before = this.state;
    this.state = state;
    if (state.watch?.id !== before.watch?.id) {
      this.cancel?.();
      this.cancel = this.told = this.closedSince = null;
      this.moments = new Map();
      this.denied = false;
      this.missed = 0;
      if (state.watch) void this.look(state.watch.id, state.watch.window);
    }
    if (JSON.stringify(state) !== JSON.stringify(before)) this.ports.changed();
  }

  private async look(id: string, window: WatchWindow): Promise<void> {
    const where = await this.find(window);
    if (this.state.watch?.id !== id) return;
    const shows = where === 'front' || where === 'shown', found = where === 'unseen' ? 'away' : where;
    if (!shows) this.miss(where === 'unseen' ? this.missed + 1 : 0);
    if (found !== this.told) {
      const mine = this.turn, reply = await this.ports.agentd('POST', '/watch/seen', { id, state: found });
      if (this.state.watch?.id !== id) return;
      if (reply.status === 200) {
        this.told = found;
        if (mine === this.turn) this.take(reply.body as unknown as WatchState);
      }
    }
    if (shows && !this.waits()) await this.show(id, window);
    if (this.state.watch?.id === id) this.cancel = this.ports.after(LOOK_MS, () => void this.look(id, window));
  }

  private waits(): boolean {
    const read = this.ports.indicatorRead();
    return read !== null && (this.ports.now() - read) % (INDICATOR_AFTER_MS + INDICATOR_WAIT_MS) > INDICATOR_AFTER_MS;
  }

  /** Gives agentd what the window shows now, and what it asks for of that. */
  private async show(id: string, window: WatchWindow): Promise<void> {
    const current = () => this.state.watch?.id === id && !this.ports.paused();
    const taken = await this.ports.reader.picture(window, current);
    if (!current()) return;
    if (!('why' in taken)) this.miss(0, false);
    else this.miss(taken.why === 'paused' ? this.missed : this.missed + 1, taken.why === 'permission_denied' || this.denied);
    if ('why' in taken) {
      this.moments = new Map();
      return;
    }
    const image = this.ports.images.createFromBuffer(Buffer.from(taken.image, 'base64')), seq = this.seq++;
    this.moments.set(seq, momentOf(image));
    this.moments.delete(seq - KEPT);
    const next = await this.ports.agentd('POST', '/watch/frame', { id, seq, gray: grayOf(image) });
    if (!current() || next.status !== 200) return;
    const { on, read, now, moments } = next.body as unknown as { on: boolean; read: boolean; now: boolean; moments: number[] };
    if (!on) return this.load();
    const kept = this.moments, allowed = () => this.allowed(window, current, kept);
    if ((now || read) && !await allowed()) return;
    if (now) await this.ports.agentd('POST', '/watch/picture', { id, jpeg: wholeOf(image), now });
    if (!current()) return;
    if (read && !this.reading) void this.read(id, image, allowed);
    if (moments.length === 0 || !await allowed()) return;
    const asked = moments.map((n) => this.moments.get(n));
    if (asked.at(-1)) await this.ports.agentd('POST', '/watch/picture', { id, jpeg: together(this.ports.images, asked), now: false });
  }

  /** Whether what was taken of `window` while `kept` was the moments may still be sent. */
  private async allowed(window: WatchWindow, current: () => boolean, kept: Map<number, NativeImage>): Promise<boolean> {
    const why = await this.ports.reader.refusal(window, current);
    if (this.moments !== kept) return false;
    if (why !== null) this.moments = new Map();
    return why === null;
  }

  /** Beside the look, not in it: the system's first reading can take many seconds. */
  private async read(id: string, image: NativeImage, allowed: () => Promise<boolean>): Promise<void> {
    this.reading = true;
    const words = await this.ports.helper.request('ocr.recognize', { image: wordsOf(image) });
    this.reading = false;
    if (words.ok && await allowed()) await this.ports.agentd('POST', '/watch/words', { id, lines: words.result.lines.map((l) => l.text) });
  }

  private miss(missed: number, denied = this.denied): void {
    const before = JSON.stringify(this.shown());
    this.missed = missed;
    this.denied = denied;
    if (JSON.stringify(this.shown()) !== before) this.ports.changed();
  }

  /** What the pages show. agentd calls a window `paused` too that is there but may not or cannot be looked at. */
  shown(): WatchState {
    const { watch } = this.state;
    if (!watch) return this.state;
    const sees: WatchSees = this.denied ? 'no_permission' : this.missed >= MISSED_SAID ? 'no_picture' : watch.sees;
    return { ...this.state, watch: { ...watch, paused: watch.paused && this.missed === 0, sees } };
  }

  /** agentd's word for where `window` is, or `unseen`, `away` to agentd: it did not go, but is excluded or the windows cannot be read.
   *  The list lacks a minimized window and one on another Space, which may come back. */
  private async find(window: WatchWindow): Promise<'front' | 'shown' | 'away' | 'unseen' | 'gone'> {
    if (!this.ports.alive(window.pid)) return 'gone';
    if (this.ports.paused()) {
      this.moments = new Map();
      return 'away';
    }
    const listed = await this.list();
    // One that was away already stays so.
    if (listed === null) return this.state.watch?.paused && this.missed === 0 ? 'away' : 'unseen';
    const front = this.ports.front();
    const w = decodeWindows({ windows: listed }).find((x) => x.windowId === window.window_id && x.pid === window.pid);
    if (w === undefined && front?.pid === window.pid && front.windowId !== window.window_id && listed.some((x) => x.window_id === front.windowId)) {
      this.closedSince ??= this.ports.now();
      return this.ports.now() - this.closedSince >= CLOSED_MS ? 'gone' : 'away';
    }
    this.closedSince = null;
    if (w === undefined) return 'away';
    if (!this.pickable(w)) {
      this.moments = new Map();
      return 'unseen';
    }
    return front?.windowId === w.windowId ? 'front' : 'shown';
  }

  private async list(): Promise<C12Window[] | null> {
    const r = await this.ports.helper.request('windows.list', { include_titles: true });
    return r.ok ? r.result.windows.filter((w) => w.alpha !== 0 && w.bounds.width >= MIN_SIDE && w.bounds.height >= MIN_SIDE) : null;
  }

  /** Of a known program, not ours, not one the user excluded, and not a browser's, whose page changes unseen. */
  private pickable(w: ReturnType<typeof decodeWindows>[number]): boolean {
    return w.appName !== null && w.appId !== null
      && captureBlockReason(windowNow([w], w.windowId, null, false)!.window, this.ports.blacklist(), this.ports.ownPids()) === null;
  }
}
