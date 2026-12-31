// The window of the collaboration bar: where it stands, whose the keyboard is, and what of it a picture must not show.
import { screen, systemPreferences, type BrowserWindow, type Rectangle, type WebContents } from 'electron';
import { contains, overlaps, PANEL_ACTION, PANEL_ROLE, PANEL_STATE, type PanelRequest } from '../../common/capture.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { i18n } from '../../common/i18n.ts';
import { afterSeconds } from '../../common/sleep.ts';
import { ORIGIN } from '../../common/ui.ts';
import { type Region, within } from '../interactive-overlay.ts';
import { captureBounds, releaseKeyWindow } from '../platform/index.ts';
import type { MacAddon } from '../preview/window.ts';
import { Bar, type BarPorts } from './bar.ts';
import { asideLocation, panelLocation } from './entry.ts';
import { sourceWindowId } from './frames.ts';
import { isolated } from './media.ts';
import type { SharedVoicePress } from '../../common/push-to-talk.ts';
import type { BarAct, BarFields, BarView } from '../../../../../protocol/ui-bridge/collaboration.mts';
import type { CollaborationState, PressPhase } from '../../../../../protocol/ui-bridge/desktop.mts';

/** The clear room the window keeps round its card, for the card's shadow and the ✕ on its edge (CollabBar.module.css). */
const ROOM = { side: 14, top: 12, bottom: 18 };
/** The window at rest and the tallest it grows to (a card that asks). */
const WIDTH = 420 + 2 * ROOM.side, REST = 42 + ROOM.top + ROOM.bottom, TALLEST = 170 + ROOM.top + ROOM.bottom;
const POLL_MS = 1000 / 30;
const SLIDE_MS = 160;
/** How long the card stays aside after her last step. */
const RETURN_MS = 700;
/** Of a control larger than this only the middle, where she presses, has to be free. */
const PRESSED = { width: 480, height: 96 };

interface PanelOptions extends Pick<BarPorts, 'dictation' | 'listensOn' | 'mayListen' | 'check' | 'log'> {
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
  // Keep the requested size. At fractional display scales getBounds rounds the edges
  // outwards and reusing that size makes the window grow on every move.
  private height = REST;
  private bottom = 0;
  /** Where the user dragged the bar, by its left and bottom edges: the next one opens there. */
  private parked: { x: number; bottom: number } | null = null;
  /** What of the page takes the pointer, in the window; everything else, and all of it while a button she presses is under it, lets clicks through. */
  private solid: Region[] = [];
  private held = false;
  private through: boolean | null = false;
  private pressed = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private targets: Rectangle[] = [];
  /** Where the card stood before it made way, by its left and bottom edges. */
  private home: { x: number; bottom: number } | null = null;
  private slide: ReturnType<typeof setInterval> | null = null;
  private homing: ReturnType<typeof setTimeout> | null = null;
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

  state(s: CollaborationState) {
    this.bar?.state(s);
    if (this.homing) clearTimeout(this.homing);
    this.homing = this.home && s.phase !== 'acting' ? setTimeout(() => this.goHome(), RETURN_MS) : null;
  }

  /** The controls she acts on now, in DIP: the card makes way for them. */
  makeWay(targets: Rectangle[]) {
    this.targets = targets.map(({ x, y, width, height }) => {
      const w = Math.min(width, PRESSED.width), h = Math.min(height, PRESSED.height);
      return { x: x + (width - w) / 2, y: y + (height - h) / 2, width: w, height: h };
    });
    const win = this.open(), card = this.card();
    this.reach();
    if (!win || !card || this.held || !this.targets.some(t => overlaps(card, t))) return;
    const to = asideLocation(screen.getDisplayMatching(card).workArea, card, this.targets, this.o.avoid());
    if (!to) return;
    const now = win.getBounds();
    if (!this.home || this.moved(now)) this.home = { x: now.x, bottom: now.y + this.height };
    this.glide(win, now.x + to.x - card.x, now.y + this.height + to.y - card.y);
  }

  private goHome() {
    const win = this.open(), { home } = this;
    this.home = null;
    if (win && home && !this.held && !this.moved(win.getBounds())) this.glide(win, home.x, home.bottom);
  }

  /** The user put the window elsewhere since it was last placed; that place is kept for the next bar. */
  private moved(now: Rectangle): boolean {
    if (!this.placed || (now.x === this.placed.x && now.y === this.placed.y)) return false;
    this.parked = { x: now.x, bottom: now.y + this.height };
    return true;
  }

  private glide(win: BrowserWindow, x: number, bottom: number) {
    this.still();
    const from = win.getBounds(), start = performance.now(), fromBottom = from.y + this.height;
    const step = () => {
      if (this.open() !== win) return this.still();
      const t = systemPreferences.getAnimationSettings().prefersReducedMotion ? 1 : Math.min(1, (performance.now() - start) / SLIDE_MS);
      const e = 1 - (1 - t) ** 3;
      this.bottom = Math.round(fromBottom + (bottom - fromBottom) * e);
      this.place(win, Math.round(from.x + (x - from.x) * e), this.bottom - this.height);
      if (t >= 1) this.still();
    };
    this.slide = setInterval(step, 1000 / 60);
    step();
  }

  private still() {
    if (this.slide) clearInterval(this.slide);
    this.slide = null;
  }

  /** The card in DIP. */
  card(): Rectangle | null {
    const win = this.open(), card = this.solid[0];
    if (!win || !card) return null;
    const { x, y } = win.getBounds();
    return { x: x + card.x, y: y + card.y, width: card.width, height: card.height };
  }

  /** Her pointer's input is on its way: on Windows the helper opens this window to it for that time, and closes it as it was. */
  pressing(on: boolean) {
    this.pressed = on;
    this.through = null;
  }

  private reach() {
    const win = this.open();
    if (!win || !this.ready || this.pressed) return;
    const b = win.getBounds(), at = screen.getCursorScreenPoint(), card = this.card();
    const under = !!card && this.targets.some(t => overlaps(card, t));
    const through = !this.held && (under || !!this.slide || !this.solid.some(r => within(r, at.x - b.x, at.y - b.y)));
    if (through === this.through) return;
    this.through = through;
    win.setIgnoreMouseEvents(through, { forward: true });
  }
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
  holdingFocus() { return this.win?.isFocused() === true || this.handoff !== null; }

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
      this.o.log('keyboard ' + (win.isFocused() ? 'still in the bar' : 'given back, its new place not readable'));
      return false;
    })().catch(() => false);
    void pending.then(() => { if (this.handoff === pending) this.handoff = null; });
  }

  /** Protected panels can be absent from the system window list. Also mask their known bounds.
   *  The mask is the tallest the panel grows to: it must not move when a review card opens, or the grant being checked is lost. */
  bounds() {
    const win = this.open();
    if (!win) return null;
    // A bar dragged below the work area reaches past the tallest extent kept inside it.
    const grown = this.extent(win, TALLEST), now = win.getBounds();
    const x = Math.min(grown.x, now.x), y = Math.min(grown.y, now.y);
    return captureBounds(screen, { x: x + ROOM.side, y: y + ROOM.top,
      width: Math.max(grown.x + grown.width, now.x + now.width) - x - 2 * ROOM.side,
      height: Math.max(grown.y + grown.height, now.y + now.height) - y - ROOM.top - ROOM.bottom });
  }
  windowId() { return sourceWindowId(this.open()?.getMediaSourceId() ?? ''); }
  /** The panel at `height` with its bottom edge where it was left, kept inside the work area of its display. */
  private extent(win: BrowserWindow, height: number): Rectangle {
    const now = win.getBounds();
    if (this.moved(now)) this.bottom = now.y + this.height;
    const area = screen.getDisplayMatching(now).workArea;
    return { x: now.x, y: Math.max(area.y, Math.min(this.bottom, area.y + area.height) - height), width: now.width, height };
  }
  private place(win: BrowserWindow, x: number, y: number) {
    win.setBounds({ x, y, width: WIDTH, height: this.height });
    this.placed = win.getBounds();
  }
  private fit(win: BrowserWindow, height: number) {
    // Four DIP are whole pixels at every quarter-step scale. Keep the bottom
    // edge and the mask fixed while the card grows into its clear top margin.
    const box = this.extent(win, Math.min(TALLEST, Math.max(REST, Math.ceil(height / 4) * 4)));
    this.height = box.height;
    this.place(win, box.x, box.y);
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
    if (old) this.moved(old.getBounds());
    this.restart?.abort();
    this.restart = null;
    this.bar?.close();
    this.bar = this.win = this.handoff = this.view = this.placed = null;
    this.standby = this.ready = this.held = this.through = false;
    this.solid = [];
    this.home = null;
    this.still();
    if (this.poll) clearInterval(this.poll);
    if (this.homing) clearTimeout(this.homing);
    this.poll = this.homing = null;
    old?.destroy();
    if (!id) return;
    const win = this.win = isolated(this.o.preload, PANEL_ROLE, this.o.pages, { width: WIDTH, height: REST });
    this.o.addon?.setPreventsActivation(win.getNativeWindowHandle());
    // Leave the document centre open, especially when a draft and a source share the display.
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = WIDTH, height = this.height = REST;
    const kept = this.parked && { x: this.parked.x, y: this.parked.bottom - height };
    const at = position ?? (kept && contains(area, { x: kept.x + width / 2, y: kept.y + height / 2, width: 0, height: 0 }) ? kept : null) ?? panelLocation(area, { width, height }, this.o.avoid());
    this.place(win, at.x, at.y);
    this.bottom = at.y + height;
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
      restart: () => this.o.restart((this.restart ??= new AbortController()).signal),
      end: () => end(),
      after: (ms, fn) => afterSeconds(ms / 1000, fn), now: Date.now,
      dictation: this.o.dictation, listensOn: this.o.listensOn, mayListen: this.o.mayListen, check: this.o.check, log: this.o.log,
    }, scope, unsent);
    const end = () => {
      if (this.win !== win) return;
      const { standby } = this;
      this.show(null);
      if (standby) return;
      void (async () => {
        // An end agentd did not take leaves sharing on with no bar: ask once more, then stop it here.
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await input({ phase: 'end' }).catch(() => null);
          if (this.win) return;
          if (r?.status === 200) return this.o.withdraw('stopped', id);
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
    win.webContents.ipc.on(PANEL_ACTION, (_event, act: BarAct | 'ready', d: BarFields) => {
      if (!current()) return;
      if (act === 'ready') {
        this.ready = true;
        win.webContents.send(PANEL_STATE, this.view);
        this.reach();
        win.showInactive();
        this.poll ??= setInterval(() => this.reach(), POLL_MS);
      } else if (act === 'size') {
        this.solid = d.solid!;
        this.fit(win, d.height!);
        this.reach();
      } else if (act === 'hold') {
        this.held = d.on!;
        this.reach();
      }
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
