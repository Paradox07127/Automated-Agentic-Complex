// Each front window, user action and typed text as a `POST /context/timeline` record, the window with its tree and an action with what changed in it.
import type { AttentionSample, AttentionWindow, BlacklistRules, Rect } from '../../common/attention.ts';
import { BoundedQueue } from '../../common/bounded-queue.ts';
import { type CaptureWindow, captureBlockReason, readGate, type ReadRefusal } from '../../common/capture-rules.ts';
import { str } from '../../common/json.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  filterRecord, keepRecord, type TimelinePolicy, timelineRecord, type TimelineRecord, type TimelineTree, toTarget,
} from '../../common/timeline.ts';
import { captureWindow } from '../../common/typing.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { actionsOn, watchActions } from '../stream/activity.ts';
import { TypingWatch } from './typing-watch.ts';

export interface TimelinePorts {
  helper: HelperPort;
  axWatch: AxWatchMux;
  workspace: WorkspaceWatch;
  /** `POST /context/timeline`; the HTTP status, 0 when agentd could not be reached. */
  post(body: { records: TimelineRecord[] }): Promise<number>;
  blacklist(): BlacklistRules;
  policy(): TimelinePolicy;
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  every(ms: number, fn: () => void): () => void;
  log(line: string): void;
}

const TICK_MS = 500;
const POST_SECONDS = 5;
/** The actions within this of the first are one tree read. */
const READ_DELAY_MS = 300;
/** A read that found no change is made once more this much later: what the click started may still be changing. */
const RETRY_DELAY_MS = 700;
/** Seconds an action of an app not yet sampled in front waits for the sample that shows it (one beat is 1 s). */
const EARLY_S = 1.5;
const READ_KINDS = new Set(['click', 'context_menu', 'submit']);

/** A record and the window it was made in, which it is filtered against; `retried` once its read found no change. */
interface Pending { record: TimelineRecord; window: CaptureWindow; retried?: boolean }

/** A tree read, `tree` null with nothing to carry (`same`: nothing new in it); `lines` are its unnumbered lines, null for a
 *  truncated tree, which a diff would miss lines of. */
interface Read { tree: TimelineTree | null; lines: Set<string> | null; same?: boolean }

/** A tree's lines, each without its number, which every line above an added or removed one shifts. */
const unnumbered = (line: string): string => line.replace(/^(\t*)\d+ /, '$1');

/** A front window as recorded: a tab switch keeps the pid and window id. */
interface Shown { pid: number; windowId: number | null; title: string | null; urlHost: string | null; incognito: boolean | null }

const sameShown = (a: Shown | null, b: Shown | null): boolean => a === b || (a !== null && b !== null && a.pid === b.pid
  && a.windowId === b.windowId && a.title === b.title && a.urlHost === b.urlHost && a.incognito === b.incognito);

/** `s` shows `w` in front, down to the title and URL host its record is filtered on. */
function shows(s: AttentionSample | null, w: CaptureWindow): s is AttentionSample {
  const f = s?.front;
  return !!s && !!f && f.pid === w.window.pid && f.windowId === w.window.windowId
    && f.title === w.window.title && f.urlHost === w.window.urlHost && s.frontIncognito === w.incognito;
}

const sameRect = (a: Rect | null, b: Rect | null): boolean => a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y
  && a.width === b.width && a.height === b.height);

/** The helper names the window an action was in: another window or tab than `f` is not recorded as `f`. */
function inWindow(data: Record<string, unknown>, f: AttentionWindow): boolean {
  const own = typeof data.target === 'object' && data.target !== null ? (data.target as Record<string, unknown>).window_title : null;
  return typeof own !== 'string' || own === f.title;
}

export class TimelineRecorder {
  private readonly ports: TimelinePorts;
  private readonly typing: TypingWatch;
  /** Records waiting to be posted; past `CAPACITY` the oldest are dropped. */
  private queue = new BoundedQueue<TimelineRecord>();
  private latestSample: AttentionSample | null = null;
  private cancelTick: (() => void) | null = null;
  /** agentd's screen intake is on. */
  private on = false;
  /** `input.actions` as last asked for; `actionsFailed` once the helper refused it, asked again at the next tick. */
  private actions = false;
  private actionsFailed = false;
  /** The last `input.actions` stop is not answered yet: what the helper sends until then may have been caught in a pause,
   *  so no start goes before. */
  private stopping = false;
  private loggedActions: string | null = null;
  /** The front window recorded last, blocked or not. */
  private shown: Shown | null = null;
  /** The lines of the tree agentd last took for `shown`: an action's tree is the lines not among them. */
  private base: Set<string> | null = null;
  /** The record with the tree queued last for `shown`, whose lines become `base` when a post of it succeeds. */
  private unsent: { record: TimelineRecord; lines: Set<string> } | null = null;
  /** Bumped by each window change and stop, so an older window's tree is dropped. */
  private generation = 0;
  private reading = false;
  /** The answer of the read for `inflight`, held until a sample taken `after` it; `readClean` while every sample since the
   *  read began showed the batch's window at `readBounds`, the bounds the helper read the window at. */
  private held: { read: Read | null; after: number } | null = null;
  private readClean = true;
  private readBounds: Rect | null = null;
  private windowPending: Pending | null = null;
  /** Actions waiting for the next read, and the ones the read in flight is for. */
  private waiting: Pending[] = [];
  private inflight: Pending[] = [];
  /** `input.action`s whose pid or window title was not the sampled front's, with their time: an app or window switched to
   *  before the next beat. */
  private early: { data: Record<string, unknown>; ts: number }[] = [];
  private cancelRead: (() => void) | null = null;
  /** A failed request can return after a permission was withdrawn and granted again. */
  private retryBatch: TimelineRecord[] | null = null;
  private policy: TimelinePolicy | null = null;
  private lastPost = 0;
  private loggedFailure: string | null = null;
  private loggedRefusal = false;

  constructor(ports: TimelinePorts) {
    this.ports = ports;
    this.typing = new TypingWatch(ports);
  }

  private get running(): boolean {
    return this.cancelTick !== null;
  }

  start(): void {
    if (this.running) return;
    this.lastPost = this.seconds();
    this.cancelTick = this.ports.every(TICK_MS, () => this.tick());
    this.settingsChanged();
    this.typing.start();
  }

  /** The helper said hello (true) or went (false). */
  helper(running: boolean): void {
    this.typing.helper(running);
  }

  /** AttentionSampler's `onIntake`, also while stopped: a pause drops what was gathered before it. The next tick starts
   *  `input.actions` again. */
  intake(on: boolean): void {
    this.on = on;
    this.typing.intake(on);
    if (on) return;
    // A new one, so a batch on its way is not put back into it.
    this.queue = new BoundedQueue();
    if (this.actions) this.setActions(false);
  }

  /** The queue is kept for the next start unless an intake pause comes between. */
  stop(): void {
    if (!this.running) return;
    this.cancelTick?.();
    this.cancelTick = null;
    this.typing.stop();
    if (this.actions) this.setActions(false);
  }

  /** Each AttentionSampler sample (`onSample`): a new front window is recorded with its whole tree, then the early
   *  actions of the app it shows in front. */
  update(sample: AttentionSample): void {
    this.latestSample = sample;
    this.typing.update(sample);
    const reading = this.inflight.at(-1);
    if (reading && (!shows(sample, reading.window) || this.treeRefusal(sample, reading.window) !== null
      || !sameRect(sample.frontBounds, this.readBounds))) {
      this.readClean = false;
    }
    const held = this.held;
    if (reading && held && sample.ts >= held.after) {
      const batch = this.inflight;
      this.held = null;
      this.inflight = [];
      this.carry(batch, this.readClean ? held.read : null);
      this.next(false);
    }
    const early = this.early;
    this.early = [];
    if (!this.running || !this.actions || sample.locked || sample.asleep) return;
    this.showWindow(sample);
    const f = sample.front;
    for (const e of early) {
      if (f !== null && e.data.pid === f.pid && inWindow(e.data, f) && this.seconds() - e.ts <= EARLY_S) {
        this.act(e.data, sample, f, e.ts);
      }
    }
  }

  private showWindow(sample: AttentionSample): void {
    const f = sample.front;
    const next = f && f.pid !== null ? { pid: f.pid, windowId: f.windowId, title: f.title, urlHost: f.urlHost, incognito: sample.frontIncognito }
      : null;
    if (sameShown(next, this.shown)) return;
    this.leaveWindow();
    this.shown = next;
    if (!f || !next) return;
    const window = this.frontWindow(sample, f);
    const reason = captureBlockReason(window, this.ports.blacklist(), this.ports.ownPids());
    if (reason !== null && reason !== 'secure_input') return;
    const pending = { record: timelineRecord('window', this.seconds(), f), window };
    if (reason === 'secure_input') {
      this.enqueue(pending);
      return;
    }
    this.windowPending = pending;
    void this.read();
  }

  /** A helper event; only `input.action` is read, and only for the sampled front window. */
  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'input.action' || !this.running || !this.actions || !actionsOn(this.ports.helper)) return;
    const s = this.latestSample;
    if (!s || s.locked || s.asleep || typeof data.pid !== 'number') return;
    if (s.front === null || data.pid !== s.front.pid || !inWindow(data, s.front)) {
      this.early.push({ data, ts: this.seconds() });
      return;
    }
    this.act(data, s, s.front, this.seconds());
  }

  /** An action in `f`, the front window of sample `s`, at `ts`. */
  private act(data: Record<string, unknown>, s: AttentionSample, f: AttentionWindow, ts: number): void {
    const kind = data.kind;
    if (kind !== 'click' && kind !== 'context_menu' && kind !== 'shortcut' && kind !== 'submit') return;
    const window = this.frontWindow(s, f);
    const reason = captureBlockReason(window, this.ports.blacklist(), this.ports.ownPids());
    if (reason !== null && reason !== 'secure_input') return;
    const record = { ...timelineRecord(kind, ts, f), target: toTarget(data.target), keys: str(data.keys) };
    if (!READ_KINDS.has(kind) || reason === 'secure_input') {
      this.enqueue({ record, window });
      return;
    }
    this.waiting.push({ record, window });
    this.scheduleRead();
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private frontWindow(s: AttentionSample, f: AttentionWindow): CaptureWindow {
    return { window: f, incognito: s.frontIncognito, secureInput: s.secureInput };
  }

  /** readGate for the tree of `w`, which `s` shows in front. */
  private treeRefusal(s: AttentionSample, w: CaptureWindow): ReadRefusal | null {
    const policy = this.ports.policy();
    return readGate({ ...w, secureInput: s.secureInput }, { purpose: 'timeline', rules: this.ports.blacklist(), ownPids: this.ports.ownPids(),
      shareWindowText: policy.allowText, paused: !this.on, screenOff: s.locked || s.asleep });
  }

  private setActions(on: boolean): void {
    this.actions = on;
    this.actionsFailed = false;
    if (!on) {
      this.early = [];
      this.leaveWindow();
      this.shown = null;
      this.stopping = true;
    }
    void watchActions(this.ports.helper, 'timeline', on).then((reply) => {
      if (!on) this.stopping = false;
      if (reply.ok) {
        this.loggedActions = null;
        return;
      }
      if (reply.error.code !== this.loggedActions) this.ports.log(`TIMELINE input.actions failed code=${reply.error.code}`);
      this.loggedActions = reply.error.code;
      if (this.actions === on) this.actionsFailed = true;
    });
  }

  /** The window's actions still waiting for a tree go without one; while the intake is paused they are dropped. */
  private leaveWindow(): void {
    this.generation += 1;
    this.base = null;
    this.unsent = null;
    this.held = null;
    this.cancelRead?.();
    this.cancelRead = null;
    if (this.on) {
      for (const p of [...(this.windowPending ? [this.windowPending] : []), ...this.inflight, ...this.waiting]) this.enqueue(p);
    }
    this.windowPending = null;
    this.inflight = [];
    this.waiting = [];
  }

  private scheduleRead(ms = READ_DELAY_MS): void {
    if (this.cancelRead !== null || this.reading || this.held !== null) return;
    // A one-shot on the periodic port.
    const cancel = this.ports.every(ms, () => {
      cancel();
      this.cancelRead = null;
      void this.read();
    });
    this.cancelRead = cancel;
  }

  /** One `ax.window_tree` at a time: the pending window's whole tree first, else for the waiting actions what is new in it. A tree is
   *  carried once a sample taken after the read shows the batch's window still in front (`update`). */
  private async read(): Promise<void> {
    const shown = this.shown, s = this.latestSample;
    if (this.reading || this.held !== null || !shown) return;
    const windowRead = this.windowPending;
    const batch = windowRead ? [windowRead] : this.waiting.splice(0);
    if (batch.length === 0) return;
    this.windowPending = null;
    let retry = false;
    const last = batch.at(-1)!.window;
    if (!shows(s, last) || this.treeRefusal(s, last) !== null) {
      this.carry(batch, null);
    } else {
      this.reading = true;
      this.readClean = true;
      this.inflight = batch;
      this.readBounds = s?.frontBounds ?? null;
      const generation = this.generation;
      const reply = await this.ports.helper.request('ax.window_tree', { pid: shown.pid, ...(s?.frontBounds ? { window_bounds: s.frontBounds } : {}) });
      this.reading = false;
      if (generation === this.generation) {
        const read = this.readOf(reply, windowRead ? null : this.base);
        retry = read?.same === true && batch.some((p) => !p.retried);
        if (read && !retry) {
          this.held = { read, after: this.seconds() };
          return;
        }
        this.inflight = [];
        if (retry) {
          for (const p of batch) if (p.retried) this.enqueue(p);
          this.waiting.unshift(...batch.filter((p) => !p.retried).map((p) => ({ ...p, retried: true })));
        } else this.carry(batch, read);
      }
    }
    this.next(retry);
  }

  private next(retry: boolean): void {
    if (this.windowPending) void this.read();
    else if (this.waiting.length > 0) this.scheduleRead(retry ? RETRY_DELAY_MS : READ_DELAY_MS);
  }

  /** The helper's answer against `base`, null for the whole tree; null for a failed read. */
  private readOf(reply: HelperAnswer<'ax.window_tree'>, base: Set<string> | null): Read | null {
    if (!reply.ok) {
      if (reply.error.code !== this.loggedFailure) this.ports.log(`TIMELINE ax.window_tree failed code=${reply.error.code}`);
      this.loggedFailure = reply.error.code;
      return null;
    }
    this.loggedFailure = null;
    const { matched, secure, truncated, text } = reply.result;
    if (!matched || secure) return { tree: null, lines: null };
    const lines = text.split('\n');
    const read = { lines: truncated ? null : new Set(lines.map(unnumbered)) };
    if (base === null) return { ...read, tree: { mode: 'full', text } };
    const added = lines.filter((line) => !base.has(unnumbered(line)));
    return { ...read, tree: added.length === 0 ? null : { mode: 'diff', text: added.map((line) => `+${line}`).join('\n') }, same: added.length === 0 };
  }

  /** The tree goes on the last record of the batch, none for a null `read` or one with nothing new; the next is compared with
   *  it only when agentd gets it and it is complete. */
  private carry(batch: Pending[], read: Read | null): void {
    const tree = read?.tree ?? null, last = batch.at(-1)!;
    for (const p of batch.slice(0, -1)) this.enqueue(p);
    const kept = this.enqueue({ ...last, record: { ...last.record, tree } });
    if (!kept?.tree) return;
    // Until agentd takes this tree, a diff would have no base there.
    this.base = null;
    this.unsent = read?.lines ? { record: kept, lines: read.lines } : null;
  }

  private enqueue(p: Pending): TimelineRecord | null {
    const kept = filterRecord(p.record, p.window, this.ports.blacklist(), this.ports.ownPids(), this.ports.policy());
    if (kept) this.queue.append([kept]);
    return kept;
  }

  settingsChanged(): void {
    if (!this.running && !this.policy) return;
    const before = this.policy;
    const policy = this.ports.policy();
    this.policy = policy;
    if (before) {
      this.typing.settingsChanged(before, policy);
      if ((before.allowText && !policy.allowText) || (before.allowTypedText && !policy.allowTypedText)
        || (before.senseCounts && !policy.senseCounts)) {
        const keep = (r: TimelineRecord) => keepRecord(r, policy);
        this.queue.retain(keep);
        if (this.retryBatch) this.retryBatch = this.retryBatch.map(r => (
          r.text === null && r.value_len === null && r.target?.value == null ? r : { ...r, target: r.target && { ...r.target } }
        )).filter(keep);
      }
    }
    if (!this.running) return;
    const on = policy.allowText && this.on;
    // A restart's stop is answered before the start goes: a helper that runs requests side by side may take them out of order.
    if ((on !== this.actions && !(on && this.stopping)) || this.actionsFailed) this.setActions(on);
  }

  private tick(): void {
    // Paused, nothing is gathered: only a stop the helper refused is asked for again.
    if (!this.on && !this.actionsFailed) return;
    this.settingsChanged();
    const s = this.latestSample;
    for (const r of s ? this.typing.tick() : []) {
      const window = captureWindow(r, s!.front, s!.frontIncognito, s!.secureInput);
      this.enqueue({ record: { ...r, window_id: window.window.windowId, window_title: window.window.title }, window });
    }
    const now = this.seconds();
    if (this.retryBatch || this.queue.count === 0
      || (this.queue.count < BoundedQueue.BATCH && now - this.lastPost < POST_SECONDS)) return;
    const queue = this.queue, batch = queue.drain();
    this.retryBatch = batch;
    this.lastPost = now;
    void this.ports.post({ records: batch }).then((status) => {
      const retry = this.retryBatch!;
      this.retryBatch = null;
      if (status >= 400 && status < 500) {
        if (!this.loggedRefusal) this.ports.log(`TIMELINE post refused status=${status}`);
        this.loggedRefusal = true;
      } else if (status < 200 || status >= 300) {
        queue.putBack(retry);
      } else {
        this.loggedRefusal = false;
        if (this.unsent && batch.includes(this.unsent.record)) {
          this.base = this.unsent.lines;
          this.unsent = null;
        }
      }
    });
  }
}
