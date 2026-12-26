// The window of the collaboration bar: where it stands, whose the keyboard is, and what of it a picture must not show.
import { clipboard, screen, type BrowserWindow, type Rectangle, type WebContents } from 'electron';
import { PANEL_ACTION, PANEL_ROLE, PANEL_STATE, type PanelRequest } from '../../common/capture.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { i18n } from '../../common/i18n.ts';
import { afterSeconds } from '../../common/sleep.ts';
import { ORIGIN } from '../../common/ui.ts';
import { captureBounds, releaseKeyWindow } from '../platform/index.ts';
import type { MacAddon } from '../preview/window.ts';
import { Bar, type BarPorts } from './bar.ts';
import { panelLocation } from './entry.ts';
import { sourceWindowId } from './frames.ts';
import { isolated } from './media.ts';
import type { SharedVoicePress } from '../../common/push-to-talk.ts';
import type { BarAct, BarView } from '../../../../../protocol/ui-bridge/collaboration.mts';
import type { CollaborationState, PressPhase } from '../../../../../protocol/ui-bridge/desktop.mts';

/** The panel at rest and the tallest it grows to (a review card with a proposal). */
const WIDTH = 420, REST = 46, TALLEST = 170;

interface PanelOptions extends Pick<BarPorts, 'dictation' | 'draftTarget' | 'listensOn' | 'mayListen' | 'check' | 'log'> {
  preload: string;
  /** Answers the page's own files, as in the app's other windows. */
  pages(request: Request): Promise<Response>;
  client: Pick<AgentdApi, 'json'>;
  addon: Pick<MacAddon, 'setPreventsActivation'> | null;
  verifyFocus?(): Promise<boolean>;
  avoid(): Rectangle[];
  /** Takes the bar's microphone button; false when another take runs. */
  press?(phase: PressPhase, page: WebContents, to: { share: SharedVoicePress }): boolean;
  withdraw(cause: string, id: string): void;
  restart(panel: AbortSignal): Promise<void>;
}

export class CollaborationPanel {
  private win: BrowserWindow | null = null;
  private bar: Bar | null = null;
  /** The page draws. */
  private ready = false;
  private view: BarView | null = null;
  private standby = false;
  private restart: AbortController | null = null;
  private speaking = false;
  private readonly o: PanelOptions;
  private handoff: Promise<boolean> | null = null;
  /** Where the panel was last put, and the bottom edge it grows up from. A frame that differs was moved by the user. */
  private placed: Rectangle | null = null;
  private bottom = 0;
  constructor(o: PanelOptions) {
    this.o = o;
  }

  focus(): boolean {
    const win = this.open();
    if (!this.ready || !win) return false;
    win.show();
    win.focus();
    this.bar!.focus();
    return true;
  }

  private open(): BrowserWindow | null { return this.win && !this.win.isDestroyed() ? this.win : null; }

  state(s: CollaborationState) { this.bar?.state(s); }
  notice(code: string, request?: PanelRequest) { this.bar?.notice(code, request); }
  /** Whether the microphone may be open can have changed. The recorder tells it from inside a take's start or end, so it is read after that. */
  refresh() { queueMicrotask(() => this.bar?.draw()); }

  /** Her voice plays or stopped. */
  speaks(on: boolean) {
    if (on === this.speaking) return;
    this.speaking = on;
    this.bar?.speaks(on);
  }

  /** A press of the talk key or of 说话, while a collaboration runs. */
  press(): SharedVoicePress | null { return this.ready && !this.standby && this.o.dictation && this.open() ? this.bar!.press() : null; }

  /** A frame can be dropped during a focus transition. It never gets an exception to the privacy checks. */
  holdingFocus() { return this.focused() || this.handoff !== null; }

  private returning(win: BrowserWindow) {
    const probe = this.o.verifyFocus;
    if (this.win !== win || !probe || this.handoff) return;
    const pending = this.handoff = (async () => {
      // Allow the compositor to restore the previously active editor. Every attempt is read-only.
      for (const ms of [16, 32, 64]) {
        await new Promise(resolve => setTimeout(resolve, ms));
        if (this.win !== win || win.isDestroyed()) return false;
        if (!win.isFocused() && await probe() && !win.isFocused()) return true;
      }
      return false;
    })().catch(() => false);
    void pending.then(() => { if (this.handoff === pending) this.handoff = null; });
  }

  focused() { return this.win?.isFocused() === true; }
  /** Protected panels can be absent from the system window list. Also mask their known bounds.
   *  The mask is the tallest the panel grows to: it must not move when a review card opens, or the grant being checked is lost. */
  bounds() {
    const win = this.open();
    if (!win) return null;
    // A bar dragged below the work area reaches past the tallest extent kept inside it.
    const grown = this.extent(win, TALLEST), now = win.getBounds();
    const x = Math.min(grown.x, now.x), y = Math.min(grown.y, now.y);
    return captureBounds(screen, { x, y, width: Math.max(grown.x + grown.width, now.x + now.width) - x,
      height: Math.max(grown.y + grown.height, now.y + now.height) - y });
  }
  frame() { return this.open()?.getBounds() ?? null; }
  windowId() { return sourceWindowId(this.open()?.getMediaSourceId() ?? ''); }
  /** The panel at `height` with its bottom edge where it was left, kept inside the work area of its display. */
  private extent(win: BrowserWindow, height: number): Rectangle {
    const now = win.getBounds(), was = this.placed;
    if (!was || now.x !== was.x || now.y !== was.y || now.height !== was.height) this.bottom = now.y + now.height;
    const area = screen.getDisplayMatching(now).workArea;
    return { x: now.x, y: Math.max(area.y, Math.min(this.bottom, area.y + area.height) - height), width: now.width, height };
  }
  private fit(win: BrowserWindow, height: number) {
    win.setBounds(this.extent(win, Math.min(TALLEST, Math.max(REST, Math.ceil(height)))));
    this.placed = win.getBounds();
  }

  show(id: string | null, scope: CollaborationState['scope'] = 'display', standby = false) {
    const old = this.open();
    if (!id && standby && old) {
      this.standby = true;
      this.handoff = null;
      this.bar!.standby();
      return;
    }
    const position = this.standby && old ? this.extent(old, REST) : null, unsent = this.standby ? this.bar!.unsent : '';
    this.restart?.abort();
    this.restart = null;
    this.bar?.close();
    this.bar = this.win = this.handoff = this.view = this.placed = null;
    this.standby = this.ready = false;
    old?.destroy();
    if (!id) return;
    const win = this.win = isolated(this.o.preload, PANEL_ROLE, this.o.pages, { width: WIDTH, height: REST });
    this.o.addon?.setPreventsActivation(win.getNativeWindowHandle());
    // Leave the document centre open, especially when a draft and a source share the display.
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const [width, height] = win.getSize();
    const at = position ?? panelLocation(area, { width, height }, this.o.avoid());
    win.setPosition(at.x, at.y);
    const current = () => this.open() === win;
    const input = (fields: Record<string, unknown>) => this.o.client.json('POST', '/live/input', { ...fields, session_id: id });
    const bar = this.bar = new Bar({
      input,
      show: view => {
        this.view = view;
        if (this.ready && current()) win.webContents.send(PANEL_STATE, view);
      },
      yieldFocus: async () => {
        // Non-activating panels can deliver blur after submission. Set the focus barrier first.
        if (win.isFocused()) {
          this.returning(win);
          releaseKeyWindow(win);
        }
        return !this.handoff || await this.handoff;
      },
      hasKeyboard: () => win.isFocused(),
      copy: text => clipboard.writeText(text),
      restart: () => this.o.restart((this.restart ??= new AbortController()).signal),
      end: () => end(),
      after: (ms, fn) => afterSeconds(ms / 1000, fn), now: Date.now,
      draftTarget: this.o.draftTarget, dictation: this.o.dictation, listensOn: this.o.listensOn, mayListen: this.o.mayListen, check: this.o.check, log: this.o.log,
    }, scope, unsent);
    const end = () => {
      if (this.win !== win) return;
      const { standby } = this;
      this.show(null);
      if (standby) return;
      void (async () => {
        // An end agentd did not take leaves sharing on with no bar: ask once more, then stop it here.
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await input({ phase: 'end', mode: 'ask' }).catch(() => null);
          if (r?.status === 200 || this.win) return;
          this.o.log('end ' + (r ? 'status=' + r.status : 'connection failed'));
        }
        this.o.withdraw('panel_end_failed', id);
      })();
    };
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.on('blur', () => this.returning(win));
    win.on('closed', end);
    win.webContents.once('render-process-gone', end);
    win.webContents.ipc.on(PANEL_ACTION, (_event, act: BarAct | 'ready', d: { text?: string; press?: PressPhase; height?: number }) => {
      if (!current()) return;
      if (act === 'ready') {
        this.ready = true;
        win.webContents.send(PANEL_STATE, this.view);
        win.showInactive();
      } else if (act === 'size') this.fit(win, d.height!);
      else if (act === 'end') end();
      else if (act === 'mic' && !this.standby && !this.o.listensOn()) {
        // A take the hot key or 说话 opened in this bar goes on.
        if (this.o.press?.(d.press!, win.webContents, { share: bar.press() }) === false) bar.busy();
      } else if (act !== 'mic' || d.press === 'down') bar.act(act, d);
    });
    if (this.speaking) bar.speaks(true);
    bar.draw();
    void win.loadURL(`${ORIGIN}/stack.html#/collab?lang=${i18n.language}`).catch(end);
  }
}
