// The activity recorder over the platform helper (`workspace.watch`, `ax.watch`): the front app's
// focus, value, selection and window changes become `POST /context/events` batches while agentd runs and
// `plugins.screen_awareness` is on.
import {
  ActivityCoalescer, type ActivityElement, type ActivityEvent, type ActivityPolicy, appElement, captureWindow, decodeElement,
  eventsBody, filterEvent,
} from '../../common/activity.ts';
import { type AttentionSample, type BlacklistRules, hides } from '../../common/attention.ts';
import { BoundedQueue } from '../../common/bounded-queue.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface ActivityPorts {
  helper: HelperPort;
  /** Shared `ax.watch` mux. */
  axWatch: AxWatchMux;
  /** Shared `workspace.watch` broadcaster. */
  workspace: WorkspaceWatch;
  /** `POST /context/events`; the HTTP status, 0 when agentd could not be reached. */
  post(body: { events: Record<string, unknown>[] }): Promise<number>;
  /** `<agentd_state_dir>/blacklist.json`'s rules now. */
  blacklist(): BlacklistRules;
  /** Read at each notification and tick: `share_typed_text`, `sense_input_counts`, `redact_sensitive`. */
  policy(): ActivityPolicy;
  /** Not AttentionSampler.reading, read at each tick and notification: agentd's screen intake is off or not yet confirmed on, so nothing is watched. */
  intakePaused(): boolean;
  /** This shell's processes (main and helper), never watched. */
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  /** Runs `fn` every `ms` until the returned function is called. */
  every(ms: number, fn: () => void): () => void;
  log(line: string): void;
  /** Each event as it is queued (TimelineRecorder.mirror). */
  timeline?(e: ActivityEvent): void;
}

/** The AX notifications under the helper's names. */
const NOTIFICATIONS = ['focus', 'window', 'title', 'value', 'selection'];
/** The recorder's subscription on the shared `ax.watch`, beside the screen context's. */
const WATCH_ID = 'activity';
/** Electron and Chromium apps build their AX tree only when asked. */
const MANUAL_ACCESSIBILITY = new Set(['com.microsoft.VSCode', 'com.todesktop.230313mzl4w4u92', 'com.openai.codex',
  'com.anthropic.claudefordesktop', 'md.obsidian']);
const TICK_MS = 500;
const POST_SECONDS = 5;

interface Front { pid: number; name: string | null; bundleId: string | null }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export class ActivityRecorder {
  private readonly ports: ActivityPorts;
  private coalescer = new ActivityCoalescer();
  private readonly queue = new BoundedQueue<ActivityEvent>();
  private latestSample: AttentionSample | null = null;
  private cancelTick: (() => void) | null = null;
  private stopWorkspace: (() => void) | null = null;
  private target: Front | null = null;
  /** The pid the helper watches and whether it sends the selected text and the value. */
  private watched: { pid: number; selected: boolean } | null = null;
  /** `workspace.watch` answered; after a restart the supervisor asks for it and the `ax.watch` again. */
  private workspaceWatched = false;
  /** The last tick found the intake paused and detached the watch. */
  private intakeOff = false;
  private focusedInfo: ActivityElement | null = null;
  /** Bumped by each attach and stop, so an older attach's answers are dropped. */
  private generation = 0;
  /** Bumped by each intake pause, so a batch posted before it is not put back after it. */
  private pauses = 0;
  /** `axWatch.pauses` at the last pauseIntake: a pause begun and ended between two ticks, or while stopped, is one more. */
  private pausesSeen: number;
  private posting = false;
  private lastPost = 0;
  private loggedFailure: string | null = null;

  constructor(ports: ActivityPorts) {
    this.ports = ports;
    this.pausesSeen = ports.axWatch.pauses;
  }

  private get running(): boolean {
    return this.cancelTick !== null;
  }

  /** Each AttentionSampler sample (`onSample`). */
  update(sample: AttentionSample): void {
    this.latestSample = sample;
  }

  /** agentd is up and `plugins.screen_awareness` is on. */
  start(): void {
    if (this.running) return;
    this.lastPost = this.seconds();
    this.cancelTick = this.ports.every(TICK_MS, () => this.tick());
    this.stopWorkspace ??= this.ports.workspace.subscribe((data) => this.workspaceChanged(data));
    void this.watchWorkspace();
  }

  /** The queue is kept for the next start unless an intake pause comes between. */
  stop(): void {
    if (!this.running) return;
    this.cancelTick?.();
    this.cancelTick = null;
    this.stopWorkspace?.();
    this.stopWorkspace = null;
    this.intakeOff = false;
    this.generation += 1;
    this.detach();
    void this.unwatch();
  }

  /** The helper said hello (true) or went (false). The watches that answered come back with the supervisor; the ones that
   *  never did are asked for here. */
  helper(running: boolean): void {
    if (!running || !this.running) return;
    if (!this.workspaceWatched) void this.watchWorkspace();
    else if (this.watched === null) void this.attachFront();
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (!this.running || data.reason !== 'front_app') return;
    if (typeof data.front_pid === 'number') void this.attachFront();
    else void this.attach(null);
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private paused(): boolean {
    const s = this.latestSample;
    return s !== null && (s.locked || s.asleep);
  }

  private async watchWorkspace(): Promise<void> {
    const reply = await this.ports.workspace.ensure();
    if (reply.ok) this.workspaceWatched = true;
    else this.ports.log(`ACTIVITY workspace.watch failed code=${reply.error.code}`);
    await this.attachFront();
  }

  /** NSWorkspace.frontmostApplication: the front of an `attention.sample` without titles, input or audio. */
  private async attachFront(): Promise<void> {
    if (this.ports.intakePaused()) {
      // The first unpaused tick attaches.
      this.pauseIntake();
      return;
    }
    // It gathers again before a tick sees the resume, so the next pause must drop what it gathers.
    this.intakeOff = false;
    const generation = ++this.generation;
    const reply = await this.ports.helper.request('attention.sample', {});
    if (generation !== this.generation) return;
    const f = reply.ok ? reply.result.front : null;
    const front = f ? { pid: f.pid, name: f.name, bundleId: f.app_id } : null;
    await this.attach(front, generation);
  }

  /** ActivityRecorder.attach: our own and blacklisted apps are not watched. */
  private async attach(front: Front | null, generation = ++this.generation): Promise<void> {
    if (!this.running || generation !== this.generation) return;
    this.detach();
    if (!front || hides(this.ports.blacklist(), { app: front.name, bundleId: front.bundleId, pid: front.pid, windowId: null,
      title: null, urlHost: null }, this.ports.ownPids())) {
      // Also a watch asked for by an attach this one overtook, which never set `watched`.
      await this.unwatch();
      return;
    }
    const selected = this.ports.policy().allowTypedText;
    const reply = await this.requestWatch(front, selected);
    if (!this.running || generation !== this.generation) return;
    if (!reply.ok) {
      this.watched = null;
      if (reply.error.code !== this.loggedFailure) this.ports.log(`ACTIVITY ax.watch failed pid=${front.pid} code=${reply.error.code}`);
      this.loggedFailure = reply.error.code;
      return;
    }
    this.loggedFailure = null;
    this.watched = { pid: front.pid, selected };
    this.target = front;
    if (this.paused()) return;
    const now = this.seconds();
    this.coalescer.app(appElement(front.pid, front.name, front.bundleId), now);
    // The watch's answer carries the window and the focus once (not on Windows).
    if ('window' in reply.result) this.windowChanged(front, asObject(reply.result.window), now);
    const element = decodeElement(reply.result.element, front.pid, front.name, front.bundleId);
    if (element) {
      this.focusedInfo = element;
      this.coalescer.focus(element, now);
    }
  }

  /** A window event with the window the helper read. */
  private windowChanged(target: Front, window: Record<string, unknown> | null, now: number): void {
    const title = str(window?.title), doc = str(window?.doc);
    if (this.focusedInfo) this.focusedInfo = { ...this.focusedInfo, windowTitle: title, doc };
    this.coalescer.window(appElement(target.pid, target.name, target.bundleId, title, doc), now);
  }

  private detach(): void {
    this.target = null;
    this.focusedInfo = null;
  }

  private async unwatch(): Promise<void> {
    this.watched = null;
    await this.ports.axWatch.set(WATCH_ID, null);
  }

  /** ActivityRecorder.handle. The helper sends the focused element and, with `source_key`, the key of the one notified: a
   *  value or selection change counts when that is the element last focused. Without `source_key` (Windows) the focused
   *  element stands in for the one notified. */
  private handle(data: Record<string, unknown>): void {
    const target = this.target;
    if (!target || data.pid !== target.pid || this.paused() || this.ports.intakePaused()) return;
    const now = this.seconds();
    const element = decodeElement(data.element, target.pid, target.name, target.bundleId);
    const source = str(data.source_key);
    const focused = this.focusedInfo;
    const fromFocused = focused !== null && element !== null
      && (source === null ? element.key === focused.key : source === focused.key && element.key === source);
    switch (data.notification) {
      case 'focus':
        if (!element) return;
        this.focusedInfo = element;
        this.coalescer.focus(element, now);
        return;
      case 'window':
      case 'title':
        if ('window' in data) {
          this.windowChanged(target, asObject(data.window), now);
          return;
        }
        if (!element) return;
        if (this.focusedInfo) this.focusedInfo = { ...this.focusedInfo, windowTitle: element.windowTitle, doc: element.doc };
        this.coalescer.window(appElement(target.pid, target.name, target.bundleId, element.windowTitle, element.doc), now);
        return;
      case 'value':
        if (!fromFocused || !focused || !element) return;
        this.focusedInfo = { ...focused, valueLength: element.valueLength, value: element.value };
        this.coalescer.valueChanged(this.focusedInfo, now);
        return;
      case 'selection':
        if (!fromFocused || !focused || !element) return;
        this.coalescer.selectionChanged({ ...focused,
          selectedText: this.ports.policy().allowTypedText ? element.selectedText : null }, now);
        return;
    }
  }

  private pauseIntake(): void {
    this.pausesSeen = this.ports.axWatch.pauses;
    if (this.intakeOff) return;
    this.intakeOff = true;
    this.generation += 1;
    this.pauses += 1;
    this.detach();
    // What it gathered before the pause would be posted after it.
    this.coalescer = new ActivityCoalescer();
    this.queue.drain(BoundedQueue.CAPACITY);
    void this.unwatch();
  }

  private tick(): void {
    if (this.ports.intakePaused()) {
      this.pauseIntake();
      return;
    }
    if (this.ports.axWatch.pauses !== this.pausesSeen) {
      // A pause no tick saw drops what was gathered before it like one a tick saw, then attaches again.
      this.intakeOff = false;
      this.pauseIntake();
    }
    if (this.intakeOff) {
      this.intakeOff = false;
      void this.attachFront();
    }
    const now = this.seconds();
    const policy = this.ports.policy();
    // `ax.watch` reads the selected text and the value only when asked: a change of share_typed_text watches again.
    if (this.target && this.watched && this.watched.selected !== policy.allowTypedText) void this.rewatch(this.target, policy.allowTypedText);
    const sample = this.latestSample;
    if (!sample || sample.locked || sample.asleep) return;
    const rules = this.ports.blacklist(), ownPids = this.ports.ownPids();
    for (const event of this.coalescer.tick(now)) {
      const window = captureWindow(event, sample.front, sample.frontIncognito, sample.secureInput);
      const kept = filterEvent(event, window, rules, ownPids, policy);
      if (kept) {
        this.queue.append([kept]);
        this.ports.timeline?.(kept);
      }
    }
    if (this.posting || this.queue.count === 0
      || (this.queue.count < BoundedQueue.BATCH && now - this.lastPost < POST_SECONDS)) return;
    const batch = this.queue.drain();
    this.posting = true;
    this.lastPost = now;
    const pauses = this.pauses;
    void this.ports.post(eventsBody(batch)).then((status) => {
      this.posting = false;
      if ((status < 200 || status >= 300) && pauses === this.pauses) this.queue.putBack(batch);
    });
  }

  /** `selected` is share_typed_text, which the selected text and the value are read for. */
  private requestWatch(front: Front, selected: boolean): Promise<HelperAnswer<'ax.watch'>> {
    return this.ports.axWatch.set(WATCH_ID, {
      pid: front.pid,
      notifications: NOTIFICATIONS,
      readSelectedText: selected,
      readValue: selected,
      manualAccessibility: front.bundleId !== null && MANUAL_ACCESSIBILITY.has(front.bundleId),
      onNotification: (data) => this.handle(data),
    }).then((r) => r ?? { ok: false as const, error: { code: 'unavailable', message: 'axWatch' } });
  }

  private async rewatch(front: Front, selected: boolean): Promise<void> {
    this.watched = { pid: front.pid, selected };
    const reply = await this.requestWatch(front, selected);
    if (!reply.ok) this.ports.log(`ACTIVITY ax.watch failed pid=${front.pid} code=${reply.error.code}`);
  }
}
