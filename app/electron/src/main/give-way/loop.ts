import { type AttentionSample, fromHelper, type HelperY, type Rect, type ReflexState } from '../../common/attention.ts';
import { feedRects, CaptureHider } from '../../common/give-way.ts';
import type { KeepClearRect } from '../../common/keepclear.ts';
import type { Point } from '../../common/placement.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import type { C12Focus, HelperOp } from '../../common/ops.generated.ts';

interface GiveWayPorts {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  ownPids(): readonly number[];
  reflex(): ReflexState | null;
  keepClear(rects: KeepClearRect[]): void;
  hideOnScreenCapture(): boolean;
  avatarHidden(): boolean;
  /** Hiding her would end the collaboration. */
  collaborating(): boolean;
  systemPaused(): boolean;
  setHidden(hidden: boolean, reason: 'capture' | 'capture_end'): void;
  log(line: string): void;
  helperY: HelperY;
  mainHeight(): number;
  unitAt(p: Point): number;
}

/** The longest wait, in seconds, before an app that does not answer for its focus is asked again. */
const SILENT_MAX = 10;

function sameReflex(a: ReflexState | null, b: ReflexState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.rect.x === b.rect.x && a.rect.y === b.rect.y && a.rect.w === b.rect.w && a.rect.h === b.rect.h;
}

export class GiveWay {
  private readonly ports: GiveWayPorts;
  private rects: KeepClearRect[] = [];
  private feeding = false;
  private revision = 0;
  private focusFailures = 0;
  private frontPid: number | null = null;
  /** The front app timed out on `misses` reads of its focus in a row and is not asked before `until`, ms. */
  private silent: { misses: number; until: number } | null = null;
  /** The last read was left out in that wait: nothing new may come after it, so a later sample makes it. */
  private owed = false;
  private feedAgain = false;
  private running = false;
  private readonly hider = new CaptureHider();
  private readonly failed = new Map<string, string>();
  private unsubWorkspace: (() => void) | null = null;
  private lastDialogKey: string | null = null;
  private lastDialogAt = 0;
  private lastDialogButtons: Rect[] = [];
  private lastReflex: ReflexState | null = null;

  constructor(ports: GiveWayPorts) {
    this.ports = ports;
    this.unsubWorkspace = ports.workspace.subscribe((data) => this.workspaceChanged(data));
  }

  get captureHidden(): boolean {
    return this.hider.hidden;
  }

  helper(running: boolean): void {
    this.invalidate();
    this.running = running;
    if (!running) {
      if (this.rects.length > 0) this.handOn([]);
      return;
    }
    void this.ports.workspace.ensure().then((r) => this.answered('workspace.watch', r));
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (!this.running) return;
    // A new desktop or window can have exactly the same field coordinates.
    this.invalidate();
    if (data.reason === 'screens') {
      if (this.rects.length) this.handOn([]);
    } else if (data.reason === 'front_app' || data.reason === 'space') {
      const kept = this.rects.filter((rect) => rect.kind !== 'text_input' && rect.kind !== 'caret' && rect.kind !== 'dialog');
      if (kept.length !== this.rects.length) this.handOn(kept);
    }
  }

  /** A helper event: an app that reports a new focus or window answers again. */
  event(name: string, data: Record<string, unknown>): void {
    if (name === 'ax.notification' && data.pid === this.frontPid && (data.notification === 'focus' || data.notification === 'window')) this.silent = null;
  }

  sampled(s: AttentionSample, freshWorkspace: boolean): void {
    const p = this.ports, frontPid = s.front?.pid ?? null;
    if (frontPid !== this.frontPid) this.silent = null;
    this.frontPid = frontPid;
    const step = this.hider.sampled(s, p.avatarHidden() || p.collaborating(), p.hideOnScreenCapture);
    if (step !== null) {
      p.setHidden(step.hide, step.hide ? 'capture' : 'capture_end');
      p.log(step.hide ? 'CAPTURE hide' : 'CAPTURE show');
    }
    if (s.locked || s.asleep || step?.hide) this.suspend();
    else {
      const reflex = p.reflex(), reflexChanged = !sameReflex(reflex, this.lastReflex);
      if (this.running) this.lastReflex = reflex;
      if (freshWorkspace || reflexChanged || (this.owed && !this.waiting())) void this.feed();
    }
  }

  userSetHidden(): void {
    this.hider.userSet();
    this.suspend();
  }

  stop(): void {
    this.running = false;
    this.invalidate();
    this.unsubWorkspace?.();
    this.unsubWorkspace = null;
  }

  private clearButtons(): void {
    this.lastDialogKey = null;
    this.lastDialogButtons = [];
  }

  private invalidate(): void {
    ++this.revision;
    this.clearButtons();
    this.lastReflex = null;
  }

  private suspend(): void {
    this.invalidate();
    this.feedAgain = false;
    if (this.rects.length) this.handOn([]);
  }

  private current(revision: number): boolean {
    return this.running && revision === this.revision && !this.ports.systemPaused() && !this.ports.avatarHidden();
  }

  private answered<K extends HelperOp>(op: K, r: HelperAnswer<K>): r is Extract<HelperAnswer<K>, { ok: true }> {
    if (r.ok) {
      this.failed.delete(op);
      return true;
    }
    if (this.failed.get(op) !== r.error.code) this.ports.log(`GIVEWAY ${op} failed code=${r.error.code}`);
    this.failed.set(op, r.error.code);
    return false;
  }

  private handOn(rects: KeepClearRect[]): void {
    this.rects = rects;
    this.ports.keepClear(rects);
  }

  private async feed(): Promise<void> {
    if (!this.running) return;
    const revision = this.revision;
    if (!this.current(revision)) return this.suspend();
    if (this.feeding) {
      this.feedAgain = true;
      return;
    }
    this.feeding = true;
    try {
      const [target, overlays] = await Promise.all([this.focus(revision), this.ports.helper.request('ax.overlays', {})]);
      if (!this.current(revision) || !target) return;
      const mainHeight = this.ports.mainHeight();
      const seen = this.answered('ax.overlays', overlays);
      const f = target.focus && fromHelper(target.focus.frame, mainHeight, this.ports.helperY);
      const rects = feedRects({ ...target, banners: seen ? overlays.result.banners : [],
        ime: seen ? overlays.result.ime : [], reflex: this.ports.reflex() }, mainHeight, this.ports.helperY,
        f ? this.ports.unitAt({ x: f.x + f.w / 2, y: f.y + f.h / 2 }) : 1);
      if (JSON.stringify(rects) !== JSON.stringify(this.rects)) this.handOn(rects);
    } finally {
      this.feeding = false;
      if (this.feedAgain) {
        this.feedAgain = false;
        void this.feed();
      }
    }
  }

  private waiting(): boolean {
    return this.silent !== null && performance.now() < this.silent.until;
  }

  /** `app_pid` is there even without a focused control; Windows leaves it out and the focus's pid stands in. */
  private async focus(revision: number): Promise<{ focus: C12Focus | null; buttons: Rect[] } | null> {
    this.owed = this.waiting();
    if (this.owed) return { focus: null, buttons: [] };
    const r = await this.ports.helper.request('ax.focused', {});
    if (!this.current(revision)) return null;
    const misses = r.ok || r.error.code !== 'ax_timeout' ? 0 : (this.silent?.misses ?? 0) + 1;
    // An app that was only busy answers the next read: the waits begin at the second miss in a row, each twice the last.
    const wait = misses < 2 ? 0 : Math.min(2 ** (misses - 1), SILENT_MAX);
    this.silent = misses === 0 ? null : { misses, until: performance.now() + wait * 1000 };
    if (!this.answered('ax.focused', r)) {
      // Unknown focus cannot authorize reuse of a dialog from the previous sample.
      ++this.focusFailures;
      this.clearButtons();
      return { focus: null, buttons: [] };
    }
    if (this.focusFailures) {
      this.ports.log('GIVEWAY ax.focused recovered after=' + this.focusFailures);
      this.focusFailures = 0;
    }
    const own = this.ports.ownPids();
    const app = r.result.app_pid;
    const found = r.result.focus, focus = found && !own.includes(found.pid) ? found : null;
    const pid = 'app_pid' in r.result ? (typeof app === 'number' && !own.includes(app) ? app : null) : focus?.pid ?? null;
    if (pid === null) {
      this.clearButtons();
      return { focus: null, buttons: [] };
    }
    const key = `${pid}:${focus?.editable ? 1 : 0}:${focus?.frame ? `${focus.frame.x},${focus.frame.y},${focus.frame.width},${focus.frame.height}` : ''}`;
    const now = performance.now();
    if (focus?.editable && key === this.lastDialogKey && now - this.lastDialogAt < 2000) {
      return { focus, buttons: this.lastDialogButtons };
    }
    const b = await this.ports.helper.request('ax.dialog_buttons', { pid });
    if (!this.current(revision)) return null;
    if (!this.answered('ax.dialog_buttons', b)) {
      this.clearButtons();
      return { focus, buttons: [] };
    }
    const buttons = b.result.buttons;
    this.lastDialogKey = key;
    this.lastDialogAt = now;
    this.lastDialogButtons = buttons;
    return { focus, buttons };
  }
}
