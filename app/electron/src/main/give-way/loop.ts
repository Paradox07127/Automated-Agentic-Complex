import { type AttentionSample, decodeRect, type HelperY, type ReflexState } from '../../common/attention.ts';
import { decodeFocus, decodeRects, feedRects, type Focus, fromHelper, FullscreenHider } from '../../common/give-way.ts';
import type { KeepClearRect } from '../../common/keepclear.ts';
import type { Point } from '../../common/placement.ts';
import type { HelperAnswer, HelperPort } from '../../common/push-to-talk.ts';
import type { WorkspaceWatch } from '../helper/workspace.ts';
import type { HelperOp } from '../../common/ops.generated.ts';

interface GiveWayPorts {
  helper: HelperPort;
  workspace: WorkspaceWatch;
  ownPids(): readonly number[];
  reflex(): ReflexState | null;
  keepClear(rects: KeepClearRect[]): void;
  hideOnScreenCapture(): boolean;
  avatarHidden(): boolean;
  systemPaused(): boolean;
  setHidden(hidden: boolean, reason: 'fullscreen' | 'fullscreen_exit'): void;
  log(line: string): void;
  helperY: HelperY;
  unitAt(p: Point): number;
}

export class GiveWay {
  private readonly ports: GiveWayPorts;
  private mainHeight: number | null = null;
  private rects: KeepClearRect[] = [];
  private feeding = false;
  private revision = 0;
  private screenRequest = 0;
  private focusFailures = 0;
  private feedAgain = false;
  private running = false;
  private readonly hider = new FullscreenHider();
  private readonly failed = new Map<string, string>();
  private workspaceWatched = false;
  private unsubWorkspace: (() => void) | null = null;
  private lastDialogKey: string | null = null;
  private lastDialogAt = 0;
  private lastDialogButtons: ReturnType<typeof decodeRects> = [];

  constructor(ports: GiveWayPorts) {
    this.ports = ports;
    this.unsubWorkspace = ports.workspace.subscribe((data) => this.workspaceChanged(data));
  }

  get fullscreenHidden(): boolean {
    return this.hider.hidden;
  }

  helper(running: boolean): void {
    this.invalidate();
    this.running = running;
    if (!running) {
      ++this.screenRequest;
      this.mainHeight = null;
      if (this.rects.length > 0) this.handOn([]);
      return;
    }
    if (!this.workspaceWatched) {
      void this.ports.workspace.ensure().then((r) => {
        if (this.answered('workspace.watch', r)) this.workspaceWatched = true;
      });
    }
    void this.readScreens();
  }

  private workspaceChanged(data: Record<string, unknown>): void {
    if (!this.running) return;
    // A new desktop or window can have exactly the same field coordinates.
    this.invalidate();
    if (data.reason === 'screens') {
      this.mainHeight = null;
      if (this.rects.length) this.handOn([]);
      if (!this.ports.avatarHidden() && !this.ports.systemPaused()) void this.readScreens();
    } else if (data.reason === 'front_app' || data.reason === 'space') {
      const kept = this.rects.filter((rect) => rect.kind !== 'text_input' && rect.kind !== 'caret' && rect.kind !== 'dialog');
      if (kept.length !== this.rects.length) this.handOn(kept);
    }
  }

  sampled(s: AttentionSample, freshWorkspace: boolean): void {
    const p = this.ports;
    const step = this.hider.sampled(s, p.avatarHidden(), p.hideOnScreenCapture);
    if (step !== null) {
      p.setHidden(step.hide, step.hide ? 'fullscreen' : 'fullscreen_exit');
      p.log(step.hide ? 'FULLSCREEN hide captured=true' : 'FULLSCREEN show');
    }
    if (s.locked || s.asleep || step?.hide) this.suspend();
    else if (freshWorkspace) void this.feed();
  }

  userSetHidden(): void {
    this.hider.userSet();
    this.suspend();
  }

  stop(): void {
    this.running = false;
    this.invalidate();
    ++this.screenRequest;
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

  private async readScreens(): Promise<void> {
    const request = ++this.screenRequest;
    const r = await this.ports.helper.request('screens.list', {});
    if (!this.running || request !== this.screenRequest) return;
    if (!this.answered('screens.list', r)) return;
    const main = r.result.screens.find((s) => s.primary);
    this.mainHeight = decodeRect(main?.frame)?.height ?? null;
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
      if (this.mainHeight === null) await this.readScreens();
      if (!this.current(revision) || this.mainHeight === null) return;
      const [target, overlays] = await Promise.all([this.focus(revision), this.ports.helper.request('ax.overlays', {})]);
      const mainHeight = this.mainHeight;
      if (mainHeight === null || !this.current(revision) || !target) return;
      const seen = this.answered('ax.overlays', overlays);
      const f = target.focus && fromHelper(target.focus.frame, mainHeight, this.ports.helperY);
      const rects = feedRects({ ...target, banners: seen ? decodeRects(overlays.result.banners) : [],
        ime: seen ? decodeRects(overlays.result.ime) : [], reflex: this.ports.reflex() }, mainHeight, this.ports.helperY,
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

  /** `app_pid` is there even without a focused control; Windows leaves it out and the focus's pid stands in. */
  private async focus(revision: number): Promise<{ focus: Focus | null; buttons: ReturnType<typeof decodeRects> } | null> {
    const r = await this.ports.helper.request('ax.focused', {});
    if (!this.current(revision)) return null;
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
    const decoded = decodeFocus(r.result.focus), focus = decoded && !own.includes(decoded.pid) ? decoded : null;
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
    const buttons = decodeRects(b.result.buttons);
    this.lastDialogKey = key;
    this.lastDialogAt = now;
    this.lastDialogButtons = buttons;
    return { focus, buttons };
  }
}
