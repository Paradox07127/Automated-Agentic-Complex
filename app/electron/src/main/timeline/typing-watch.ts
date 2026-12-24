// The front app's focused field as timeline records: the window and document the input is in, what was typed and what was selected.
import { type AttentionSample, type BlacklistRules, hides } from '../../common/attention.ts';
import { str } from '../../common/json.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import type { TimelineRecord } from '../../common/timeline.ts';
import { decodeElement, type FocusedField, TypingCoalescer } from '../../common/typing.ts';
import type { AxWatchMux } from '../attention/ax-watch.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

export interface TypingPorts {
  helper: HelperPort;
  axWatch: AxWatchMux;
  workspace: WorkspaceWatch;
  blacklist(): BlacklistRules;
  /** share_typed_text, read at each notification and tick. */
  typedText(): boolean;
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
  /** Whether the helper's watch sends the selected text and the value; null without a watch. */
  private watched: boolean | null = null;
  /** `workspace.watch` answered; after a restart the supervisor asks for it and the `ax.watch` again. */
  private workspaceWatched = false;
  /** agentd's screen intake is on; while it is not nothing is watched. */
  private on = false;
  private focused: FocusedField | null = null;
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
  }

  start(): void {
    if (this.running) return;
    this.stopWorkspace = this.ports.workspace.subscribe((data) => this.workspaceChanged(data));
    void this.watchWorkspace();
  }

  stop(): void {
    this.stopWorkspace?.();
    this.stopWorkspace = null;
    this.generation += 1;
    this.detach();
    void this.unwatch();
  }

  /** Also while stopped: a pause drops what was gathered before it. */
  intake(on: boolean): void {
    this.on = on;
    if (on) {
      if (this.running) void this.attachFront();
      return;
    }
    this.generation += 1;
    this.detach();
    this.coalescer = new TypingCoalescer();
    void this.unwatch();
  }

  /** The helper said hello (true) or went (false). The watches that answered come back with the supervisor; the ones that
   *  never did are asked for here. */
  helper(running: boolean): void {
    if (!running || !this.running) return;
    if (!this.workspaceWatched) void this.watchWorkspace();
    else if (this.watched === null) void this.attachFront();
  }

  /** The records closed by now; none while the screen is locked or asleep. */
  tick(): TimelineRecord[] {
    const typed = this.ports.typedText();
    // `ax.watch` reads the selected text and the value only when asked: a change of share_typed_text watches again.
    if (this.target && this.watched !== null && this.watched !== typed) void this.rewatch(this.target, typed);
    return this.away ? [] : this.coalescer.tick(this.seconds());
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (data.reason !== 'front_app') return;
    if (typeof data.front_pid === 'number') void this.attachFront();
    else void this.attach(null);
  }

  private seconds(): number {
    return this.ports.now() / 1000;
  }

  private async watchWorkspace(): Promise<void> {
    const reply = await this.ports.workspace.ensure();
    if (reply.ok) this.workspaceWatched = true;
    else this.ports.log(`TIMELINE workspace.watch failed code=${reply.error.code}`);
    await this.attachFront();
  }

  /** NSWorkspace.frontmostApplication: the front of an `attention.sample` without titles, input or audio. */
  private async attachFront(): Promise<void> {
    if (!this.on) return;
    const generation = ++this.generation;
    const reply = await this.ports.helper.request('attention.sample', {});
    if (generation !== this.generation) return;
    await this.attach(reply.ok ? reply.result.front : null, generation);
  }

  /** Our own and blacklisted apps are not watched. */
  private async attach(front: Front | null, generation = ++this.generation): Promise<void> {
    if (!this.running || generation !== this.generation) return;
    this.detach();
    if (!front || hides(this.ports.blacklist(), { app: front.name, bundleId: front.app_id, exe: front.exe, pid: front.pid, windowId: null,
      title: null, urlHost: null }, this.ports.ownPids())) {
      // Also a watch asked for by an attach this one overtook, which never set `watched`.
      await this.unwatch();
      return;
    }
    const selected = this.ports.typedText();
    const reply = await this.requestWatch(front, selected);
    if (!this.running || generation !== this.generation) return;
    if (!reply.ok) {
      this.watched = null;
      if (reply.error.code !== this.loggedFailure) this.ports.log(`TIMELINE ax.watch failed pid=${front.pid} code=${reply.error.code}`);
      this.loggedFailure = reply.error.code;
      return;
    }
    this.loggedFailure = null;
    this.watched = selected;
    this.target = front;
    if (this.away) return;
    const now = this.seconds();
    // The watch's answer carries the window and the focus once (not on Windows).
    const { window } = reply.result;
    if (window !== undefined) this.windowChanged(front, window?.title ?? null, window?.doc ?? null, now);
    this.focusChanged(decodeElement(reply.result.element, front.pid, front.name, front.app_id), now);
  }

  private windowChanged(target: Front, title: string | null, doc: string | null, now: number): void {
    if (this.focused) this.focused = { ...this.focused, windowTitle: title, doc };
    this.coalescer.place({ pid: target.pid, app: target.name, bundleId: target.app_id, windowTitle: title, doc }, now);
  }

  private focusChanged(element: FocusedField | null, now: number): void {
    if (!element) return;
    this.focused = element;
    this.coalescer.focus(element, now);
  }

  private detach(): void {
    this.target = null;
    this.focused = null;
  }

  private async unwatch(): Promise<void> {
    this.watched = null;
    await this.ports.axWatch.set(WATCH_ID, null);
  }

  /** The helper sends the focused element and, with `source_key`, the key of the one notified: a
   *  value or selection change counts when that is the element last focused. Without `source_key` (Windows) the focused
   *  element stands in for the one notified. */
  private handle(data: Record<string, unknown>): void {
    const target = this.target;
    if (!target || data.pid !== target.pid || this.away) return;
    const now = this.seconds();
    const element = decodeElement(data.element, target.pid, target.name, target.app_id);
    const source = str(data.source_key);
    const focused = this.focused;
    const fromFocused = focused !== null && element !== null
      && (source === null ? element.key === focused.key : source === focused.key && element.key === source);
    switch (data.notification) {
      case 'focus':
        this.focusChanged(element, now);
        return;
      case 'window':
      case 'title':
        if ('window' in data) {
          const window = asObject(data.window);
          this.windowChanged(target, str(window?.title), str(window?.doc), now);
        } else if (element) this.windowChanged(target, element.windowTitle, element.doc, now);
        return;
      case 'value':
        if (!fromFocused || !focused || !element) return;
        this.focused = { ...focused, valueLength: element.valueLength, value: element.value };
        this.coalescer.valueChanged(this.focused, now);
        return;
      case 'selection':
        if (!fromFocused || !focused || !element) return;
        this.coalescer.selectionChanged({ ...focused, selectedText: this.ports.typedText() ? element.selectedText : null }, now);
        return;
    }
  }

  /** `selected` is share_typed_text, which the selected text and the value are read for. */
  private requestWatch(front: Front, selected: boolean): Promise<HelperAnswer<'ax.watch'>> {
    return this.ports.axWatch.set(WATCH_ID, {
      pid: front.pid,
      notifications: NOTIFICATIONS,
      readSelectedText: selected,
      readValue: selected,
      onNotification: (data) => this.handle(data),
    }).then((r) => r ?? { ok: false as const, error: { code: 'unavailable', message: 'axWatch' } });
  }

  private async rewatch(front: Front, selected: boolean): Promise<void> {
    this.watched = selected;
    const reply = await this.requestWatch(front, selected);
    if (!reply.ok) this.ports.log(`TIMELINE ax.watch failed pid=${front.pid} code=${reply.error.code}`);
  }
}
