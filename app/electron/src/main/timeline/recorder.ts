// The timeline recorder over the platform helper (`input.actions`, `ax.window_tree`): each front window and each click,
// context menu, shortcut and submit of the user's becomes a `POST /context/timeline` record, the window with its whole
// tree and the actions with what changed in it, while agentd runs and plugins.screen_awareness and share_actions are on.
import { type ActivityEvent, captureWindow } from '../../common/activity.ts';
import type { AttentionSample, AttentionWindow, BlacklistRules, Rect } from '../../common/attention.ts';
import { BoundedQueue } from '../../common/bounded-queue.ts';
import { type CaptureWindow, captureBlockReason, readGate, type ReadRefusal } from '../../common/capture-rules.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import {
  filterRecord, type TimelineKind, type TimelinePolicy, type TimelineRecord, type TimelineTree, toTarget,
} from '../../common/timeline.ts';

export interface TimelinePorts {
  helper: HelperPort;
  /** `POST /context/timeline`; the HTTP status, 0 when agentd could not be reached. */
  post(body: { records: TimelineRecord[] }): Promise<number>;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** Read at each record and tick. */
  policy(): TimelinePolicy;
  /** Not AttentionSampler.reading, read at each tick, action, read and window change: intake off or unconfirmed, so
   *  `input.actions` is off. */
  intakePaused(): boolean;
  /** The intake pauses begun so far (`AxWatchMux.pauses`), so a tick learns of one that began and ended before it. */
  pauses(): number;
  /** This shell's processes (main and helper), never recorded. */
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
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

/** A record and the window it was made in, which it is filtered against; `retried` once its read found no change;
 *  `pauses`, `ports.pauses()` when it came, -1 during a pause. */
interface Pending { record: TimelineRecord; window: CaptureWindow; pauses: number; retried?: boolean }

/** A front window as recorded: a tab switch keeps the pid and window id. */
interface Shown { pid: number; windowId: number | null; title: string | null; urlHost: string | null; incognito: boolean | null }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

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

function base(kind: TimelineKind, ts: number, w: AttentionWindow): TimelineRecord {
  return { ts, kind, app: w.app, bundle_id: w.bundleId, pid: w.pid, window_id: w.windowId, window_title: w.title, url_host: w.urlHost,
    target: null, keys: null, text: null, tree: null };
}

export class TimelineRecorder {
  private readonly ports: TimelinePorts;
  /** Records waiting to be posted; past `CAPACITY` the oldest are dropped. */
  private readonly queue = new BoundedQueue<TimelineRecord>();
  private latestSample: AttentionSample | null = null;
  private cancelTick: (() => void) | null = null;
  /** `input.actions` as last asked for; `actionsFailed` once the helper refused it, asked again at the next tick. */
  private actions = false;
  private actionsFailed = false;
  /** `input.actions` stops not yet answered: what the helper sends before it stopped may have been caught in a pause. */
  private stopping = 0;
  private loggedActions: string | null = null;
  /** The front window recorded last, blocked or not. */
  private shown: Shown | null = null;
  /** The tree agentd last took for `shown`, which the helper diffs against. */
  private treeId: string | null = null;
  /** The record with the tree queued last for `shown`, whose id becomes `treeId` when a post of it succeeds. */
  private unsent: { record: TimelineRecord; treeId: string } | null = null;
  /** Bumped by each window change and stop, so an older window's tree is dropped. */
  private generation = 0;
  private reading = false;
  /** The answer of the read for `inflight`, held until a sample taken `after` it; `readClean` while every sample since the
   *  read began showed the batch's window at `readBounds`, the bounds the helper read the window at. */
  private held: { reply: HelperAnswer<'ax.window_tree'>; windowRead: boolean; after: number } | null = null;
  private readClean = true;
  private readBounds: Rect | null = null;
  private windowPending: Pending | null = null;
  /** Actions waiting for the next read, and the ones the read in flight is for. */
  private waiting: Pending[] = [];
  private inflight: Pending[] = [];
  /** `input.action`s whose pid or window title was not the sampled front's, with their time: an app or window switched to
   *  before the next beat. */
  private early: { data: Record<string, unknown>; ts: number; pauses: number }[] = [];
  private cancelRead: (() => void) | null = null;
  /** `ports.pauses()` at the last tick, and the pauses ticks learned of, so a batch posted before one is not put back. */
  private pausesSeen: number;
  private pauseEpoch = 0;
  /** Each queued record's `Pending.pauses`. */
  private readonly arrived = new WeakMap<TimelineRecord, number>();
  private posting = false;
  private lastPost = 0;
  private loggedFailure: string | null = null;
  private loggedRefusal = false;

  constructor(ports: TimelinePorts) {
    this.ports = ports;
    this.pausesSeen = ports.pauses();
  }

  private get running(): boolean {
    return this.cancelTick !== null;
  }

  /** agentd is up and plugins.screen_awareness is on. */
  start(): void {
    if (this.running) return;
    this.lastPost = this.seconds();
    this.cancelTick = this.ports.every(TICK_MS, () => this.tick());
    if (this.ports.policy().allowActions && !this.ports.intakePaused()) this.setActions(true);
  }

  /** The queue is kept for the next start unless an intake pause comes between. */
  stop(): void {
    if (!this.running) return;
    this.cancelTick?.();
    this.cancelTick = null;
    this.early = [];
    if (this.actions) this.setActions(false);
  }

  /** Each AttentionSampler sample (`onSample`): a new front window is recorded with its whole tree, then the early
   *  actions of the app it shows in front. */
  update(sample: AttentionSample): void {
    this.latestSample = sample;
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
      this.carry(batch, this.readClean ? held.reply : null, held.windowRead);
      this.next(false);
    }
    const early = this.early;
    this.early = [];
    if (!this.running || !this.actions || sample.locked || sample.asleep) return;
    this.showWindow(sample);
    const f = sample.front;
    for (const e of early) {
      if (f !== null && e.data.pid === f.pid && inWindow(e.data, f) && this.seconds() - e.ts <= EARLY_S) {
        this.act(e.data, sample, f, e.ts, e.pauses);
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
    const pending = { record: base('window', this.seconds(), f), window, pauses: this.arrival() };
    if (reason === 'secure_input') {
      this.enqueue(pending);
      return;
    }
    this.windowPending = pending;
    void this.read();
  }

  /** A helper event; only `input.action` is read, and only for the sampled front window. */
  event(name: string, data: Record<string, unknown>): void {
    if (name !== 'input.action' || !this.running || !this.actions || this.unsure()) return;
    const s = this.latestSample;
    if (!s || s.locked || s.asleep || typeof data.pid !== 'number') return;
    if (s.front === null || data.pid !== s.front.pid || !inWindow(data, s.front)) {
      this.early.push({ data, ts: this.seconds(), pauses: this.arrival() });
      return;
    }
    this.act(data, s, s.front, this.seconds(), this.arrival());
  }

  /** An action in `f`, the front window of sample `s`, at `ts`, come at `pauses`. */
  private act(data: Record<string, unknown>, s: AttentionSample, f: AttentionWindow, ts: number, pauses: number): void {
    const kind = data.kind;
    if (kind !== 'click' && kind !== 'context_menu' && kind !== 'shortcut' && kind !== 'submit') return;
    const window = this.frontWindow(s, f);
    const reason = captureBlockReason(window, this.ports.blacklist(), this.ports.ownPids());
    if (reason !== null && reason !== 'secure_input') return;
    const record = { ...base(kind, ts, f), target: toTarget(data.target), keys: str(data.keys) };
    if (!READ_KINDS.has(kind) || reason === 'secure_input') {
      this.enqueue({ record, window, pauses });
      return;
    }
    this.waiting.push({ record, window, pauses });
    this.scheduleRead();
  }

  /** ActivityRecorder's queued events: a value is the text typed, a selection the text selected. */
  mirror(e: ActivityEvent): void {
    if (!this.running || !this.actions || this.unsure() || (e.kind !== 'value' && e.kind !== 'selection')) return;
    const s = this.latestSample;
    if (!s || s.locked || s.asleep) return;
    const window = captureWindow(e, s.front, s.frontIncognito, s.secureInput);
    const windowId = s.front !== null && s.front.pid === e.pid ? s.front.windowId : null;
    this.enqueue({ window, pauses: this.arrival(),
      record: { ...base(e.kind === 'value' ? 'text_input' : 'selection', e.ts, { ...window.window, windowId }),
        target: { role: e.role, subrole: e.subrole, title: e.label, description: null, identifier: null, value: null }, text: e.value } });
  }

  /** Paused, or a pause begun since the last tick or the listener that ran through it not yet stopped: an event that comes
   *  now carries no time of its own and may have been caught during the pause. */
  private unsure(): boolean {
    return this.ports.intakePaused() || this.ports.pauses() !== this.pausesSeen || this.stopping > 0;
  }

  private arrival(): number {
    return this.ports.intakePaused() ? -1 : this.ports.pauses();
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private frontWindow(s: AttentionSample, f: AttentionWindow): CaptureWindow {
    return { window: f, incognito: s.frontIncognito, secureInput: s.secureInput };
  }

  /** readGate for the tree of `w`, which `s` shows in front; the tree's text is redacted by filterRecord. */
  private treeRefusal(s: AttentionSample, w: CaptureWindow): ReadRefusal | null {
    const policy = this.ports.policy();
    return readGate({ ...w, secureInput: s.secureInput }, { purpose: 'timeline', rules: this.ports.blacklist(), ownPids: this.ports.ownPids(),
      shareWindowText: policy.allowWindowText, paused: this.ports.intakePaused(), screenOff: s.locked || s.asleep, redact: policy.redact }).refusal;
  }

  private setActions(on: boolean): void {
    this.actions = on;
    this.actionsFailed = false;
    if (!on) {
      this.leaveWindow();
      this.shown = null;
      this.stopping += 1;
    }
    void this.ports.helper.request('input.actions', { enabled: on }).then((reply) => {
      if (!on) this.stopping -= 1;
      if (reply.ok) {
        this.loggedActions = null;
        return;
      }
      if (reply.error.code !== this.loggedActions) this.ports.log(`TIMELINE input.actions failed code=${reply.error.code}`);
      this.loggedActions = reply.error.code;
      if (this.actions === on) this.actionsFailed = true;
    });
  }

  /** The window's actions still waiting for a tree go without one; while the intake is paused, or unless `keep`, they
   *  are dropped. */
  private leaveWindow(keep: (p: Pending) => boolean = () => true): void {
    this.generation += 1;
    this.treeId = null;
    this.unsent = null;
    this.held = null;
    this.cancelRead?.();
    this.cancelRead = null;
    if (!this.ports.intakePaused()) {
      for (const p of [...(this.windowPending ? [this.windowPending] : []), ...this.inflight, ...this.waiting]) {
        if (keep(p)) this.enqueue(p);
      }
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

  /** One `ax.window_tree` at a time: the pending window's whole tree first, else the waiting actions' diff. A tree is
   *  carried once a sample taken after the read shows the batch's window still in front (`update`). */
  private async read(): Promise<void> {
    const shown = this.shown, s = this.latestSample;
    if (this.reading || this.held !== null || !shown || this.ports.intakePaused()) return;
    const windowRead = this.windowPending;
    const batch = windowRead ? [windowRead] : this.waiting.splice(0);
    if (batch.length === 0) return;
    this.windowPending = null;
    let retry = false;
    const last = batch.at(-1)!.window;
    if (!shows(s, last) || this.treeRefusal(s, last) !== null) {
      this.carry(batch, null, windowRead !== null);
    } else {
      this.reading = true;
      this.readClean = true;
      this.inflight = batch;
      this.readBounds = s?.frontBounds ?? null;
      const generation = this.generation;
      const params = {
        pid: shown.pid, ...(windowRead || this.treeId === null ? {} : { previous: this.treeId }),
        ...(s?.frontBounds ? { window_bounds: s.frontBounds } : {}),
      };
      const reply = await this.ports.helper.request('ax.window_tree', params);
      this.reading = false;
      if (generation === this.generation) {
        if (reply.ok && reply.result.mode !== 'no_change') {
          this.held = { reply, windowRead: windowRead !== null, after: this.seconds() };
          return;
        }
        this.inflight = [];
        retry = this.carry(batch, reply, windowRead !== null);
      }
    }
    this.next(retry);
  }

  private next(retry: boolean): void {
    if (this.windowPending) void this.read();
    else if (this.waiting.length > 0) this.scheduleRead(retry ? RETRY_DELAY_MS : READ_DELAY_MS);
  }

  /** The tree goes on the last record of the batch; the helper diffs against it next only when agentd gets it and it is
   *  complete. An action batch's first no_change puts its first-read actions back to wait for one more read instead; true
   *  then. A null `reply`, no tree read for the batch's window, sends the batch without one. */
  private carry(batch: Pending[], reply: HelperAnswer<'ax.window_tree'> | null, windowRead: boolean): boolean {
    if (reply?.ok && reply.result.mode === 'no_change' && !windowRead && batch.some((p) => !p.retried)) {
      for (const p of batch) if (p.retried) this.enqueue(p);
      this.waiting.unshift(...batch.filter((p) => !p.retried).map((p) => ({ ...p, retried: true })));
      return true;
    }
    let tree: TimelineTree | null = null;
    if (reply !== null && !reply.ok) {
      if (reply.error.code !== this.loggedFailure) this.ports.log(`TIMELINE ax.window_tree failed code=${reply.error.code}`);
      this.loggedFailure = reply.error.code;
    } else if (reply?.ok) {
      this.loggedFailure = null;
      const r = reply.result, mode = r.mode;
      if (r.matched === true && r.secure !== true && typeof r.text === 'string' && (mode === 'full' || (mode === 'diff' && !windowRead))) {
        tree = { mode, text: r.text };
      }
    }
    const last = batch.at(-1)!;
    for (const p of batch.slice(0, -1)) this.enqueue(p);
    const kept = this.enqueue({ ...last, record: { ...last.record, tree } });
    if (tree && kept?.tree) {
      // Until agentd takes this tree, a diff would have no base there.
      this.treeId = null;
      // A truncated tree misses lines a diff against it would give as added.
      this.unsent = reply?.ok && !reply.result.truncated
        ? { record: kept, treeId: reply.result.tree_id } : null;
    }
    return false;
  }

  private enqueue(p: Pending): TimelineRecord | null {
    const kept = filterRecord(p.record, p.window, this.ports.blacklist(), this.ports.ownPids(), this.ports.policy());
    if (kept) {
      this.arrived.set(kept, p.pauses);
      this.queue.append([kept]);
    }
    return kept;
  }

  private tick(): void {
    if (this.ports.pauses() !== this.pausesSeen) {
      // A pause begun since the last tick, over or not: what came before or during it would be posted after it.
      const pauses = this.pausesSeen = this.ports.pauses();
      this.pauseEpoch += 1;
      this.leaveWindow((p) => p.pauses === pauses);
      this.shown = null;
      this.early = this.early.filter((e) => e.pauses === pauses);
      this.queue.append(this.queue.drain(BoundedQueue.CAPACITY).filter((r) => this.arrived.get(r) === pauses));
      // The listener ran through the pause; a restart drops at the helper what it caught then and has not sent yet.
      if (this.actions) this.setActions(false);
    }
    const policy = this.ports.policy(), paused = this.ports.intakePaused();
    const on = policy.allowActions && !paused;
    // A restart's stop is answered before the start goes: a helper that runs requests side by side may take them out of order.
    if ((on !== this.actions && !(on && this.stopping > 0)) || this.actionsFailed) this.setActions(on);
    if (!policy.allowActions) this.queue.drain(BoundedQueue.CAPACITY);
    const now = this.seconds();
    if (!this.actions || this.posting || this.queue.count === 0
      || (this.queue.count < BoundedQueue.BATCH && now - this.lastPost < POST_SECONDS)) return;
    const batch = this.queue.drain();
    this.posting = true;
    this.lastPost = now;
    const pauseEpoch = this.pauseEpoch;
    void this.ports.post({ records: batch }).then((status) => {
      this.posting = false;
      if (status >= 400 && status < 500) {
        if (!this.loggedRefusal) this.ports.log(`TIMELINE post refused status=${status}`);
        this.loggedRefusal = true;
      } else if (status < 200 || status >= 300) {
        if (pauseEpoch === this.pauseEpoch) this.queue.putBack(batch);
      } else {
        this.loggedRefusal = false;
        if (this.unsent && batch.includes(this.unsent.record)) {
          this.treeId = this.unsent.treeId;
          this.unsent = null;
        }
      }
    });
  }
}
