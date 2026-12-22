// 拖进系统设置 (macOS): while System Settings shows a privacy list, `stack.html#/grant` in a transparent overlay over that
// window's display stands a card under the window with the app the system lists for the grants, to drag into the list, or,
// where the list takes no drop (`drops`), to choose under the list's +. The card
// flies in from the button that opened it and back once the grant reads granted; it follows the window, hides while another
// window is in front, and ends on its ✕ or when System Settings shows no window. Windows' privacy pages are a switch per app,
// with no list to drop an app into, so the guide is macOS only. Frames are DIP, top-left origin.
import type { BrowserWindow, NativeImage, Rectangle, WebContents } from 'electron';
import type { DragGrantKind, GrantGuideState } from '../../../../../protocol/ui-bridge/shell.mts';
import type { Handler } from '../../common/bridge.ts';
import { PageSession, pageSessionFor } from '../../common/page.ts';
import type { Point } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { parseRegions, type Region, within } from '../interactive-overlay.ts';
import { watch } from '../ops/events.ts';

export interface GrantGuideOptions {
  /** `stack.html#/grant`. */
  url: string;
  /** A hidden, transparent overlay window that clicks pass through and that never activates the app. */
  makeWindow(): BrowserWindow;
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
  cursor(): Point;
  /** The work area of the display that holds most of `r`. */
  workArea(r: Rectangle): Rectangle;
  /** System Settings' front window, and whether it is the front window on screen; null while it shows none. */
  settingsWindow(): Promise<{ bounds: Rectangle; front: boolean } | null>;
  /** The grant's state now (protocol.ts `PermissionState`). */
  state(kind: string): Promise<string>;
  /** The app bundle the system lists for the grants, with its name and icon; null when none is known. */
  owner(): Promise<{ path: string; name: string; icon: NativeImage } | null>;
  /** Whether the list adds the app dropped on it (platform/index.ts `privacyListsTakeDrops`). */
  drops: boolean;
}

/** The window and pointer polls. */
const FOLLOW_MS = 150;
const POINTER_MS = 1000 / 30;
/** The grant poll. */
const GRANT_MS = 1000;
/** How long System Settings may show no window before the guide ends: the window is briefly gone while a pane loads. */
const GONE_MS = 2000;
/** How long the pane may take to show its window after the URL opened. */
const APPEAR_MS = 5000;
/** The success mark's time on screen, and the page's flight back (GrantRoot's LEAVE_MS) with a frame's margin. */
const GRANTED_MS = 1100;
const LEAVE_MS = 560;
/** The drag image's side. */
const DRAG_ICON = 64;

const inPage = (r: Rectangle, page: Rectangle): Region => ({ x: r.x - page.x, y: r.y - page.y, width: r.width, height: r.height });

type ListedWindow = { bounds: Rectangle; app_id?: string | null };

/** `settingsWindow` from the helper's `windows.list`, which gives each window's app id without reading titles. */
export async function settingsWindowFrom(
  list: (params: { layer0_only: boolean; include_titles: boolean }) => Promise<readonly ListedWindow[] | null | undefined>,
): Promise<{ bounds: Rectangle; front: boolean } | null> {
  const windows = await list({ layer0_only: true, include_titles: false });
  // Front to back; the front one is the window the user works in. Its sheets and the panel list are smaller windows.
  const at = windows?.findIndex((w) => w.app_id === 'com.apple.systempreferences' && w.bounds.width >= 320 && w.bounds.height >= 240) ?? -1;
  return at < 0 ? null : { bounds: windows![at]!.bounds, front: at === 0 };
}

export class GrantGuide {
  /** `grant.onState`: the last one replayed to a new page. */
  readonly states = new PushSource('state');
  readonly drops: boolean;
  private readonly o: GrantGuideOptions;
  private win: BrowserWindow | null = null;
  private state: GrantGuideState | null = null;
  private dragPath = '';
  private dragIcon: NativeImage | null = null;
  /** The covered work area, and `from` on screen. */
  private cover: Rectangle | null = null;
  private source: Rectangle | null = null;
  private regions: Region[] = [];
  private ignoring = true;
  private timers: ReturnType<typeof setInterval>[] = [];
  private missingSince = 0;
  private reading = false;
  private finish: ((state: string) => void) | null = null;

  constructor(options: GrantGuideOptions) {
    this.o = options;
    this.drops = options.drops;
  }

  /**
   * Shows the guide for `kind` once System Settings shows its window, `from` being the button's frame on screen; resolves with the
   * grant's state when the guide ends. Resolves at once, without a guide, when no app or window is known; another guide open
   * ends first.
   */
  async open(kind: DragGrantKind, from: Rectangle): Promise<string> {
    this.stop();
    const [owner, settings] = await Promise.all([this.o.owner(), this.waitForSettings()]);
    if (!owner || !settings) return this.o.state(kind);
    this.stop();
    this.dragPath = owner.path;
    this.dragIcon = owner.icon.resize({ width: DRAG_ICON, height: DRAG_ICON });
    const cover = this.cover = this.o.workArea(settings.bounds);
    this.source = from;
    this.state = { phase: 'wait', kind, drop: this.drops, app: owner.name, icon: owner.icon.toDataURL(), anchor: inPage(settings.bounds, cover),
      from: this.fromIn(cover), shown: settings.front };
    this.states.send(this.state);
    const win = this.window();
    win.setBounds(cover);
    win.showInactive();
    this.timers = [setInterval(() => void this.follow(), FOLLOW_MS), setInterval(() => this.pointer(), POINTER_MS),
      setInterval(() => void this.check(), GRANT_MS)];
    return new Promise((resolve) => { this.finish = resolve; });
  }

  private async waitForSettings(): Promise<{ bounds: Rectangle; front: boolean } | null> {
    for (const until = Date.now() + APPEAR_MS; Date.now() < until; await new Promise((r) => setTimeout(r, FOLLOW_MS))) {
      const s = await this.o.settingsWindow();
      if (s) return s;
    }
    return null;
  }

  private fromIn(cover: Rectangle): Region | null {
    const s = this.source;
    return s && within(inPage(cover, cover), s.x - cover.x + s.width / 2, s.y - cover.y + s.height / 2) ? inPage(s, cover) : null;
  }

  private send(change: Partial<GrantGuideState>): void {
    if (!this.state) return;
    this.state = { ...this.state, ...change };
    this.states.send(this.state);
  }

  /** Follows System Settings' window; it moving to another display moves the cover. */
  private async follow(): Promise<void> {
    if (!this.state || this.state.phase !== 'wait') return;
    const s = await this.o.settingsWindow();
    if (!this.state || this.state.phase !== 'wait') return;
    if (!s) {
      if (this.missingSince === 0) this.missingSince = Date.now();
      else if (Date.now() - this.missingSince > GONE_MS) this.stop();
      return this.send({ shown: false });
    }
    this.missingSince = 0;
    const area = this.o.workArea(s.bounds);
    if (this.cover && (area.x !== this.cover.x || area.y !== this.cover.y || area.width !== this.cover.width || area.height !== this.cover.height)) {
      this.cover = area;
      this.win?.setBounds(area);
    }
    const anchor = inPage(s.bounds, area), a = this.state.anchor;
    if (anchor.x !== a.x || anchor.y !== a.y || anchor.width !== a.width || anchor.height !== a.height || s.front !== this.state.shown) {
      this.send({ anchor, shown: s.front, from: this.fromIn(area) });
    }
  }

  private async check(): Promise<void> {
    if (!this.state || this.state.phase !== 'wait' || this.reading) return;
    this.reading = true;
    const now = await this.o.state(this.state.kind).finally(() => { this.reading = false; });
    if (now !== 'granted' || !this.state || this.state.phase !== 'wait') return;
    this.send({ phase: 'granted', shown: true });
    setTimeout(() => this.leave('granted'), GRANTED_MS);
  }

  /** The card flies back, then the guide ends. */
  private leave(result: string): void {
    if (!this.state || this.state.phase === 'leave') return;
    this.send({ phase: 'leave' });
    this.regions = [];
    this.pointer();
    setTimeout(() => this.stop(result), LEAVE_MS);
  }

  /** Flips click-through over the card. */
  private pointer(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds(), m = this.o.cursor();
    const interactive = this.regions.some((r) => within(r, m.x - b.x, m.y - b.y));
    if (this.ignoring !== interactive) return;
    this.ignoring = !interactive;
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  }

  private window(): BrowserWindow {
    if (this.win) return this.win;
    const win = this.win = this.o.makeWindow();
    const contents = win.webContents, id = contents.id;
    const page = pageSessionFor(contents);
    this.o.register(contents, page, new Map([...this.o.baseOps, ...Object.entries(this.ops(contents))]));
    win.setFocusable(false);
    contents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) page.end(); });
    // A page that is gone or hung could never take its card away.
    contents.on('render-process-gone', () => this.stop());
    contents.on('unresponsive', () => this.stop());
    // Chromium starts a page's drag only in the key window; the overlay keys without activating the app.
    contents.on('before-mouse-event', (_e, mouse) => {
      if (mouse.type !== 'mouseDown' || !this.regions.some((r) => within(r, mouse.x, mouse.y))) return;
      win.setFocusable(true);
      win.focus();
    });
    win.on('closed', () => {
      page.end();
      this.o.unregister(id);
      this.win = null;
      this.stop();
    });
    void win.loadURL(this.o.url);
    return win;
  }

  private ops(contents: WebContents): Record<string, Handler<PageSession>> {
    return {
      'grant.onState': watch('grant.onState', this.states),
      // The system's drag of the app bundle: the privacy list adds the file it is dropped.
      'grant.drag': () => {
        if (this.state?.drop && this.dragIcon) contents.startDrag({ file: this.dragPath, icon: this.dragIcon });
        return null;
      },
      'grant.close': () => {
        this.leave('closed');
        return null;
      },
      'window.setInteractiveRegions': ([list]) => {
        this.regions = parseRegions(list);
        this.pointer();
        return null;
      },
    };
  }

  /** Ends the guide at once, resolving `open` with the grant's state. */
  stop(result?: string): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const kind = this.state?.kind, finish = this.finish;
    this.state = null;
    this.finish = null;
    this.regions = [];
    this.ignoring = true;
    this.missingSince = 0;
    const win = this.win;
    this.win = null;
    if (win && !win.isDestroyed()) win.destroy();
    if (!finish || kind === undefined) return;
    if (result === 'granted') finish(result);
    else void this.o.state(kind).then(finish, () => finish('unsupported'));
  }
}
