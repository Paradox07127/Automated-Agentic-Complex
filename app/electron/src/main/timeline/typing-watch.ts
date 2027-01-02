// The front app's focused field as timeline records: the window and document the input is in, what was typed and what was selected.
import { type AttentionSample, type BlacklistRules, hides, mayBePrivate } from '../../common/attention.ts';
import { captureBlockReason } from '../../common/capture-rules.ts';
import { str } from '../../common/json.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import type { TimelinePolicy } from '../../common/timeline.ts';
import { decodeElement, type FocusedField, TypingCoalescer } from '../../common/typing.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface TypingPorts {
  helper: HelperPort;
  axWatch: AxWatchMux;
  workspace: WorkspaceWatch;
  blacklist(): BlacklistRules;
  policy(): TimelinePolicy;
  ownPids(): readonly number[];
  /** Unix milliseconds. */
  now(): number;
  log(line: string): void;
}

/** The AX notifications under the helper's names. */
const NOTIFICATIONS = ['focus', 'window', 'title', 'value', 'selection'];
/** The subscription on the shared `ax.watch`, beside the screen context's. */
const WATCH_ID = 'typing';

interface Front { pid: number; name: string | null; app_id: string | null; exe?: string | null }

export class TypingWatch {
  private readonly ports: TypingPorts;
  private coalescer = new TypingCoalescer();
  private stopWorkspace: (() => void) | null = null;
  /** The screen is locked or asleep. */
  private away = false;
  private target: Front | null = null;
  private sample: AttentionSample | null = null;
  /** Text requested, including a request still in flight; null without a watch. */
  private watched: boolean | null = null;
  /** Metadata edits waiting for the focused field in the first allowed watch reply. */
  private pending: { value?: FocusedField; selection?: FocusedField } | null = null;
  /** `workspace.watch` answered; after a restart the supervisor asks for it again. */
  private workspaceWatched = false;
  /** agentd's screen intake is on; while it is not nothing is watched. */
  private on = false;
  private focusedKey: string | null = null;
  /** Bumped by each attach, stop and intake pause, so an older attach's answers are dropped. */
  private generation = 0;
  private loggedFailure: string | null = null;

  constructor(ports: TypingPorts) {
    this.ports = ports;
  }

  private get running(): boolean {
    return this.stopWorkspace !== null;
  }

  update(s: AttentionSample): void {
    this.away = s.locked || s.asleep;
    this.coalescer.sampled(s);
    if (!this.running || !this.on) return;
    this.sample = s;
    void this.watch();
  }

  start(): void {
    if (this.running) return;
    this.stopWorkspace = this.ports.workspace.subscribe((data) => this.workspaceChanged(data));
    void this.watchWorkspace();
  }

  stop(): void {
    this.stopWorkspace?.();
    this.stopWorkspace = null;
    this.detach();
  }

  /** Also while stopped: a pause drops what was gathered before it. */
  intake(on: boolean): void {
    this.on = on;
    if (on) {
      if (this.running) void this.attachFront();
      return;
    }
    this.detach();
    this.coalescer = new TypingCoalescer();
  }

  /** Remove the typing subscription before the supervisor replays watches on a new helper. */
  helper(running: boolean): void {
    if (!this.running) return;
    if (!running) return this.detach();
    if (!this.workspaceWatched) void this.watchWorkspace();
    else if (this.watched === null) void this.attachFront();
  }

  /** Don't close a metadata edit before the sample and its watch reply can fill it in. */
  tick(): ReturnType<TypingCoalescer['tick']> {
    return this.away || this.pending?.value || this.pending?.selection ? [] : this.coalescer.tick(this.seconds());
  }

  settingsChanged(before: TimelinePolicy, now: TimelinePolicy): void {
    // A pending edit gets its timestamp only when closed, possibly after consent returns.
    if (before.allowTypedText && !now.allowTypedText) this.coalescer = new TypingCoalescer();
    if (before.senseCounts && !now.senseCounts) this.coalescer.forgetCounts();
    if (before.allowTypedText !== now.allowTypedText) void this.watch();
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (data.reason !== 'front_app') return;
    this.detach();
    if (typeof data.front_pid === 'number') void this.attachFront();
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private async watchWorkspace(): Promise<void> {
    const reply = await this.ports.workspace.ensure();
    if (!this.running) return;
    if (reply.ok) this.workspaceWatched = true;
    else this.ports.log(`TIMELINE workspace.watch failed code=${reply.error.code}`);
    await this.attachFront();
  }

  /** NSWorkspace.frontmostApplication: the front of an `attention.sample` without titles, input or audio. */
  private async attachFront(): Promise<void> {
    if (!this.on || this.target) return;
    const generation = ++this.generation;
    const reply = await this.ports.helper.request('attention.sample', {});
    if (generation !== this.generation) return;
    const front = reply.ok ? reply.result.front : null;
    if (!front || hides(this.ports.blacklist(), { app: front.name, bundleId: front.app_id, exe: front.exe, pid: front.pid, windowId: null,
      title: null, urlHost: null }, this.ports.ownPids())) return;
    this.target = front;
    await this.watch();
  }

  private async watch(): Promise<void> {
    const front = this.target;
    if (!front) return;
    const s = this.sample, f = s?.front;
    const allowed = !!s && !this.away && f?.pid === front.pid && f.bundleId === front.app_id && f.windowId !== null
      && !!f.title && (!!f.urlHost || !mayBePrivate(f.bundleId, f.exe))
      && captureBlockReason({ window: f, incognito: s.frontIncognito, secureInput: s.secureInput },
        this.ports.blacklist(), this.ports.ownPids()) === null;
    if (!allowed) {
      this.pending = null;
      this.focusedKey = null;
      if (this.watched === null) return;
      this.generation += 1;
      this.watched = null;
      void this.ports.axWatch.set(WATCH_ID, null);
      return;
    }
    const selected = this.ports.policy().allowTypedText;
    if (!selected) this.pending = null;
    if (selected === this.watched) return;
    if (selected) this.pending ??= {};
    this.watched = selected;
    const generation = ++this.generation;
    const reply = await this.ports.axWatch.set(WATCH_ID, {
      pid: front.pid, notifications: NOTIFICATIONS, readSelectedText: selected, readValue: selected,
      onNotification: (data) => this.handle(data),
    });
    if (generation !== this.generation) return;
    if (!reply?.ok) {
      this.detach();
      const code = reply?.error.code ?? 'unavailable';
      if (code !== this.loggedFailure) this.ports.log(`TIMELINE ax.watch failed pid=${front.pid} code=${code}`);
      this.loggedFailure = code;
      return;
    }
    this.loggedFailure = null;
    const pending = selected ? this.pending : null;
    if (selected) this.pending = null;
    if (this.away || reply.result.pid !== front.pid) return;
    const now = this.seconds();
    const { window } = reply.result;
    if (window !== undefined) this.windowChanged(front, window?.title ?? null, window?.doc ?? null, now);
    const element = decodeElement(reply.result.element, front.pid, front.name, front.app_id);
    this.focusChanged(element, now);
    if (pending && element && element.windowTitle === this.sample?.front?.title) {
      // Complete only the edits already in the coalescer, keeping their original samples.
      const { value, selection } = pending;
      if (value?.key === element.key && value.windowTitle === element.windowTitle) value.value ??= element.value;
      if (selection?.key === element.key && selection.windowTitle === element.windowTitle) selection.selectedText ??= element.selectedText;
    }
  }

  /** A title can reach us on the focused field before the next window sample. */
  private checkTitle(title: string | null): void {
    const f = this.sample?.front;
    if (!f || f.title === title) return;
    if (this.watched === null || !title || hides(this.ports.blacklist(), { ...f, title }, this.ports.ownPids())) {
      this.sample = null;
      void this.watch();
    }
  }

  private windowChanged(target: Front, title: string | null, doc: string | null, now: number): void {
    this.checkTitle(title);
    if (this.watched === null) return;
    this.coalescer.place({ pid: target.pid, app: target.name, bundleId: target.app_id, windowTitle: title || null, doc }, now);
  }

  private focusChanged(element: FocusedField | null, now: number): void {
    if (!element) return;
    if (element.windowTitle) this.checkTitle(element.windowTitle);
    if (this.watched === null) return;
    this.focusedKey = element.key;
    this.coalescer.focus({ ...element, windowTitle: element.windowTitle || null }, now);
  }

  private detach(): void {
    this.generation += 1;
    this.target = null;
    this.sample = null;
    this.pending = null;
    this.focusedKey = null;
    if (this.watched === null) return;
    this.watched = null;
    void this.ports.axWatch.set(WATCH_ID, null);
  }

  /** The helper sends the focused element and, with `source_key`, the key of the one notified: a
   *  value or selection change counts when that is the element last focused. Without `source_key` the focused
   *  element stands in for the one notified. */
  private handle(data: Record<string, unknown>): void {
    const target = this.target;
    if (!target || data.pid !== target.pid || this.away || this.watched === null) return;
    const now = this.seconds();
    const element = decodeElement(data.element, target.pid, target.name, target.app_id);
    switch (data.notification) {
      case 'focus':
        this.focusChanged(element, now);
        return;
      case 'window':
      case 'title':
        if (data.notification === 'window') this.checkTitle(null);
        if ('window' in data) {
          const window = asObject(data.window);
          this.windowChanged(target, str(window?.title), str(window?.doc), now);
        } else if (element) this.windowChanged(target, element.windowTitle, element.doc, now);
        else this.checkTitle(null);
        return;
      case 'value':
      case 'selection': {
        const source = str(data.source_key);
        if (!element || element.key !== this.focusedKey || (source !== null && source !== element.key)) return;
        if (element.windowTitle) this.checkTitle(element.windowTitle);
        if (this.watched === null) return;
        const policy = this.ports.policy(), typed = this.watched && policy.allowTypedText;
        element.windowTitle ||= null;
        if (this.pending && policy.allowTypedText) this.pending[data.notification] = element;
        if (data.notification === 'selection') {
          element.value = null;
          if (!typed) element.selectedText = null;
          this.coalescer.selectionChanged(element, now, policy.senseCounts);
        } else {
          element.selectedText = null;
          if (!typed) element.value = null;
          this.coalescer.valueChanged(element, now, policy.senseCounts);
        }
      }
    }
  }
}
