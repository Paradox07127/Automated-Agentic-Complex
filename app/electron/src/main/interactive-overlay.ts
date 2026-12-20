// The transient overlays 调整镜头, 拍照 and 调整大小 share this window: `stack.html#<route>` in a transparent overlay over a
// visible frame, shown without taking the front app and clicked through except over the regions its page reports, which also
// key it on a press. A press outside them or a page that is gone or hung cancels. Frames are in the placement space (y up)
// unless named DIP or page.
import type { BrowserWindow, Rectangle, WebContents } from 'electron';
import { BridgeFailure, type Handler } from '../common/bridge.ts';
import type { Box } from '../common/c3.ts';
import { placementToCss } from '../common/desktop-layout.ts';
import { PageSession, pageSessionFor } from '../common/page.ts';
import type { Point, Rect } from '../common/placement.ts';
import { placementScale } from './platform/screens.ts';

export interface OverlayOptions {
  /** `stack.html#<route>`. */
  url: string;
  /** A hidden, transparent overlay window over the status level that clicks pass through and that never activates the app. */
  makeWindow(): BrowserWindow;
  toDip(r: Rect): Rectangle;
  /** A C3 global rect in the placement space. */
  fromC3(b: Box): Rect;
  /** The pointer in DIP. */
  cursor(): Point;
  /** `listener` hears each of the user's mouse presses, in C3 global points, until the returned function is called. */
  presses?(listener: (at: Point) => void): () => void;
  /** Gives the window's page the stack surface's bridge with `ops`. */
  register(contents: WebContents, page: PageSession, ops: ReadonlyMap<string, Handler<PageSession>>): void;
  unregister(id: number): void;
  baseOps: ReadonlyMap<string, Handler<PageSession>>;
}

/** A rect the page reported, in its CSS px, top-left origin. */
export interface Region { x: number; y: number; width: number; height: number }

/** The most rects one `window.setInteractiveRegions` call may report. */
export const MAX_REGIONS = 32;
/** The pointer poll. */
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
  /** The visible frame the window covers. */
  protected visible: Rect | null = null;
  protected regions: Region[] = [];
  private ignoring = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unpress: (() => void) | null = null;

  constructor(options: O) {
    this.o = options;
  }

  abstract get open(): boolean;
  /** Mid-drag click-through stays as it is. */
  protected get dragging(): boolean { return false; }
  /** The page's own ops, beside `window.setInteractiveRegions`. */
  protected abstract ops(): Record<string, Handler<PageSession>>;
  /** A key down while open; false leaves it to the page. */
  protected abstract key(name: string): boolean;
  /** A press outside the regions, or a page that is gone or hung. */
  protected abstract cancel(): void;
  /** Leaves the mode and ends with `release()`. */
  protected abstract end(): void;

  /** Placement units per CSS px (`DIP`) for `visible` (defaulting to the covered frame). */
  protected scale(visible: Rect | null = this.visible): number {
    return visible ? placementScale(visible, this.o.toDip) : 1;
  }

  stop(): void {
    this.end();
    this.win?.destroy();
    this.win = null;
  }

  /** Flips click-through over the regions; the poll's step, tests drive it. */
  tick(): void {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.open || this.dragging) return;
    const b = win.getBounds(), m = this.o.cursor();
    const interactive = this.regions.some((r) => within(r, m.x - b.x, m.y - b.y));
    if (this.ignoring !== interactive) return;
    this.ignoring = !interactive;
    win.setIgnoreMouseEvents(!interactive, { forward: true });
  }

  /** Page-measured cards stay noninteractive. Only explicit click regions take mouse input. */
  protected cards?(rects: Rect[]): void;

  protected window(): BrowserWindow {
    if (this.win) return this.win;
    const win = this.win = this.o.makeWindow();
    const contents = win.webContents, id = contents.id;
    const page = pageSessionFor(contents);
    this.o.register(contents, page, new Map([...this.o.baseOps, ...Object.entries(this.ops()),
      ['window.setInteractiveRegions', ([list, cards]) => {
        this.regions = parseRegions(list);
        if (this.cards && this.win === win) {
          const boxes: Rect[] = [];
          if (Array.isArray(cards) && cards.length <= MAX_REGIONS) {
            for (const r of cards) {
              if (finite(r?.x, r?.y, r?.w, r?.h) && r.w > 0 && r.h > 0) boxes.push({ x: r.x, y: r.y, w: r.w, h: r.h });
            }
          }
          this.cards(boxes);
        }
        this.tick();
        return null;
      }]]));
    win.setFocusable(false);
    contents.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) page.end(); });
    // A page that is gone or hung can never end the mode, and the window over the whole screen would keep the pointer.
    contents.on('render-process-gone', () => {
      page.end();
      this.cancel();
    });
    contents.on('unresponsive', () => this.cancel());
    // The panel never activates the app; a press in a region keys it so its keys reach it.
    contents.on('before-mouse-event', (_e, mouse) => {
      if (mouse.type !== 'mouseDown' || !this.regions.some((r) => within(r, mouse.x, mouse.y))) return;
      win.setFocusable(true);
      win.focus();
    });
    contents.on('before-input-event', (e, input) => {
      if (input.type !== 'keyDown' || !this.open || !this.key(input.key)) return;
      e.preventDefault();
    });
    win.on('closed', () => {
      page.end();
      this.o.unregister(id);
      this.win = null;
      this.end();
    });
    void win.loadURL(this.o.url);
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
    const win = this.win;
    this.win = null;
    if (!win || win.isDestroyed()) return;
    win.setFocusable(false);
    if (!this.ignoring) win.setIgnoreMouseEvents(true, { forward: true });
    this.ignoring = true;
    win.destroy();
  }

  private pressed(at: Point): void {
    const v = this.visible, p = this.o.fromC3({ x: at.x, y: at.y, w: 0, h: 0 });
    if (!v) return;
    const local = placementToCss({ x: p.x - v.x, y: v.y + v.h - p.y, w: 0, h: 0 }, this.scale(v));
    if (this.regions.some((r) => within(r, local.x, local.y))) return;
    this.cancel();
  }
}
