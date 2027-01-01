// A transparent overlay window over a visible frame, shown without taking the front app and clicked through except over the
// regions its page reports. Frames are in the placement space (y up) unless named DIP or page.
import type { BrowserWindow, Rectangle, WebContents } from 'electron';
import { BridgeFailure, type Handler } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import { placementToCss } from '../common/desktop-layout.ts';
import type { PageSession } from '../common/page.ts';
import { type Point, type Rect, type ScreenInfo, screenUnderFoot } from '../common/placement.ts';
import { windowPage } from './page-session.ts';
import { placementScale } from './platform/screens.ts';
import type { PageOps } from './ops/context.ts';

export interface OverlayOptions {
  url: string;
  /** A hidden, transparent overlay window over the status level that clicks pass through and that never activates the app. */
  makeWindow(): BrowserWindow;
  toDip(r: Rect): Rectangle;
  /** A C3 global rect in the placement space. */
  fromC3(b: Box): Rect;
  /** The pointer in DIP. */
  cursor(): Point;
  /** Clicks go through the regions too: a program plays a game with the user's pointer. */
  through?(): boolean;
  /** `listener` hears each of the user's mouse presses, in C3 global points, until the returned function is called. */
  presses?(listener: (at: Point) => void): () => void;
  /** Gives the window's page the stack surface's bridge with `ops`. */
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
}

/** A rect the page reported, in its CSS px, top-left origin. */
export interface Region { x: number; y: number; width: number; height: number }

export const MAX_REGIONS = 32;
const POLL_MS = 1000 / 30;

/** `x, y` is in `r` grown by `slop` on each side. */
export const within = (r: Region, x: number, y: number, slop = 0) =>
  x >= r.x - slop && x < r.x + r.width + slop && y >= r.y - slop && y < r.y + r.height + slop;
export const finite = (...v: unknown[]) => v.every((n) => typeof n === 'number' && Number.isFinite(n));

/** `window.setInteractiveRegions`' rects; anything else throws `invalid_args`. */
export function parseRegions(list: unknown): Region[] {
  const invalid = () => new BridgeFailure('invalid_args', `Region[] of up to ${MAX_REGIONS}`);
  if (!Array.isArray(list) || list.length > MAX_REGIONS) throw invalid();
  return list.map((r: Record<string, unknown>) => {
    if (!finite(r?.x, r?.y, r?.width, r?.height)) throw invalid();
    return { x: r.x as number, y: r.y as number, width: r.width as number, height: r.height as number };
  });
}

export abstract class InteractiveOverlay<O extends OverlayOptions> {
  protected readonly o: O;
  protected win: BrowserWindow | null = null;
  protected visible: Rect | null = null;
  protected regions: Region[] = [];
  /** A press that began in a region is not let go yet. */
  private readonly held = new Set<Electron.MouseInputEvent['button']>();
  protected get pressing(): boolean { return this.held.size > 0; }
  /** Whether clicks pass through; null before it shows, and when something else may have changed it. */
  private ignoring: boolean | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unpress: (() => void) | null = null;

  constructor(options: O) {
    this.o = options;
  }

  abstract get open(): boolean;
  /** Mid-drag click-through stays as it is. */
  protected get dragging(): boolean { return false; }
  /** A press in a region gives the window the keyboard. */
  protected get keyed(): boolean { return true; }
  /** The page's own ops, beside `window.setInteractiveRegions`. */
  protected abstract ops(): PageOps;
  /** A press outside the regions, or a window or page that is gone or hung. */
  protected abstract cancel(): void;
  protected abstract end(): void;

  /** Placement units per CSS px (`DIP`) for `visible` (defaulting to the covered frame). */
  protected scale(visible: Rect | null = this.visible): number {
    return visible ? placementScale(visible, this.o.toDip) : 1;
  }

  /** A placement space rect in the page (CSS px, top-left origin); null while closed. */
  toPage(r: Rect): Region | null {
    const v = this.visible;
    if (!v) return null;
    const c = placementToCss({ x: r.x - v.x, y: v.y + v.h - (r.y + r.h), w: r.w, h: r.h }, this.scale(v));
    return { x: c.x, y: c.y, width: c.w, height: c.h };
  }

  /** The display under the foot of `figure` (C3 global points); the main one, first in `screens`, without a figure. */
  protected underFoot(figure: Box | null, screens: ScreenInfo[]): ScreenInfo | undefined {
    return figure ? screenUnderFoot(this.o.fromC3(figure), screens) : screens[0];
  }

  stop(): void { this.end(); }

  /** Flips click-through over the regions, while it shows. */
  tick(): void {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.timer || this.dragging) return;
    const b = win.getBounds(), m = this.o.cursor();
    const interactive = this.open && !this.o.through?.() && this.regions.some((r) => within(r, m.x - b.x, m.y - b.y));
    if (this.ignoring === !interactive) return;
    this.ignoring = !interactive;
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  }

  /** The helper changed the click-through of windows for a step of hers: it is set again. */
  setClicksAgain(): void {
    this.ignoring = null;
    this.tick();
  }

  /** Page-measured cards stay noninteractive. Only explicit click regions take mouse input. */
  protected cards?(rects: Rect[]): void;

  protected window(): BrowserWindow {
    if (this.win) return this.win;
    const win = this.win = this.o.makeWindow();
    const contents = win.webContents, id = contents.id;
    const page = windowPage(win);
    this.o.register(contents, page, new Map([...this.o.baseOps, ...Object.entries(this.ops()),
      ['window.setInteractiveRegions', ([list, cards]) => {
        this.regions = parseRegions(list);
        if (this.cards && this.win === win) {
          this.cards(Array.isArray(cards) && cards.length <= MAX_REGIONS ? cards.filter((r) => finite(r?.x, r?.y, r?.w, r?.h)) : []);
        }
        this.tick();
        return null;
      }]]));
    win.setFocusable(false);
    // A page that is gone or hung can never end the mode, and the window over the whole screen would keep the pointer.
    contents.on('render-process-gone', () => this.cancel());
    contents.on('unresponsive', () => this.cancel());
    // The panel never activates the app; a press in a region keys it so its keys reach it.
    contents.on('before-mouse-event', (_e, mouse) => {
      if (mouse.type === 'mouseUp') this.held.delete(mouse.button);
      // One let go elsewhere sends the page no release.
      const down = mouse.type === 'mouseMove' ? mouse.modifiers : undefined;
      if (down) for (const button of this.held) if (button && !down.includes(`${button}buttondown`)) this.held.delete(button);
      // Moves come while clicks pass through too: at the next poll, a quick click would already have gone to the window behind.
      if (mouse.type === 'mouseMove') this.tick();
      if (mouse.type !== 'mouseDown' || !this.regions.some((r) => within(r, mouse.x, mouse.y))) return;
      this.held.add(mouse.button);
      if (!this.keyed) return;
      win.setFocusable(true);
      win.focus();
    });
    win.on('closed', () => {
      this.o.unregister(id);
      if (this.win !== win) return;
      this.win = null;
      this.cancel();
    });
    win.loadURL(this.o.url).catch(() => { if (this.win === win) this.cancel(); });
    return win;
  }

  /** Shows `win` over `visible` without regions and starts the poll and the press watch. */
  protected show(win: BrowserWindow, visible: Rect): void {
    this.regions = [];
    win.setBounds(this.o.toDip(visible));
    win.showInactive();
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.unpress = this.o.presses?.((at) => this.pressed(at)) ?? null;
    this.tick();
  }

  /** Stops the poll and the press watch and destroys the window. */
  protected release(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unpress?.();
    this.unpress = null;
    this.held.clear();
    const win = this.win;
    this.win = null;
    if (!win || win.isDestroyed()) return;
    win.setFocusable(false);
    win.setIgnoreMouseEvents(true);
    this.ignoring = null;
    win.destroy();
  }

  protected pressed(at: Point): void {
    const local = this.toPage(this.o.fromC3({ x: at.x, y: at.y, w: 0, h: 0 }));
    if (!local || this.regions.some((r) => within(r, local.x, local.y))) return;
    this.cancel();
  }
}
