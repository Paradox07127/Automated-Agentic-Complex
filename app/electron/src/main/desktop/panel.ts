// One desktop panel window, sized to its content and placed by its owner: `stack.html#<route>` in a
// transparent overlay, shown while its page reports cards or regions, placed by the owner's follower, and clicked through
// except where the pointer is in a region the page reported. Frames are in the placement space (y up). It takes the
// keyboard for a command the app started or right after a click in a region, without activating the app.
import type { BrowserWindow, Rectangle, WebContents } from 'electron';
import type { FollowPanel } from '../../common/desktop-follow.ts';
import { type AnchorPayload, type CardInsets, insetsOf, type PanelKind } from '../../common/desktop-layout.ts';
import { type Cancel, PageSession, pageSessionFor } from '../../common/page.ts';
import { boxContains, boxUnion } from '../../common/c3.ts';
import type { Rect } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { MAX_REGIONS } from '../interactive-overlay.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { PanelGroup, TakeWindow } from './group.ts';

/** A region the page reported, in its CSS px, top-left origin. */
export interface Region { x: number; y: number; width: number; height: number; drag: boolean }

export interface PanelOptions {
  kind: PanelKind;
  /** The page's hash route. */
  route: string;
  url: string;
  /** The subscription that tells the page is alive. */
  aliveOn: 'stack.onCards' | 'window.onAnchor';
  /** Asks for the panel's window: `take` gets it, now or later, `loading` when it already loads `url`; the returned
   *  function drops a request `take` has not answered. */
  makeWindow(take: TakeWindow): Cancel;
  /** The group whose windows share one page process with this one's: its page may open the group's windows, and after a
   *  crash its window is made again rather than loaded again. */
  group?: Pick<PanelGroup, 'opens'>;
  /** While this holds, a hidden panel keeps its window past IDLE_WINDOW_MS. */
  keep?(): boolean;
  toDip(r: Rect): Rectangle;
  /** The pointer, in DIPs, and in the placement space. */
  cursor(): { x: number; y: number };
  mouse(): { x: number; y: number };
  /** Click-through-all is on: every click passes through the panel, regions too. */
  passAll(): boolean;
  /** Gives the window's page its bridge. */
  register(contents: WebContents, page: PageSession): void;
  unregister(id: number): void;
  log(line: string): void;
  /** The page's navigation, edit menu and error log guards; absent leaves them off. */
  guard?: WebGuardPorts;
  /** The windows she is drawn behind, in the placement space: the page is cut out under them and passes clicks there.
   *  Absent, the panel stays in front. */
  covers?(): Rect[];
}

const FREEZE_SLOP = 12;
const HIDE_DELAY_MS = 1000;
const IDLE_WINDOW_MS = 12_000;
/** The wheel and the console open often and load slowly cold: their hidden windows stay this long. */
const COMMAND_IDLE_WINDOW_MS = 10 * 60_000;
const THAW_DELAY_MS = 400;
/** A page that crashed is loaded again at most this many times within CRASH_WINDOW_MS. */
const CRASH_RELOADS = 3;
const CRASH_WINDOW_MS = 60_000;
const SIZE_STEP = 2;
/** Pointer travel (pt) past which a press in a drag region drags; a shorter one is a click on the page. */
const DRAG_SLOP = 4;
/** `releaseKey` hides these routes' panels instead of ordering them front again. */
const COMMAND_ROUTES = new Set(['/cmd', '/console']);
/** A hidden command panel's window size, the size it was made at. */
const CLOSED_SIZE = 100;
/** An animated move's ms per DIP of its largest change, as macOS's own animated setBounds measured (which blocks the main
 *  process for its whole length), and its step. */
const GLIDE_MS_PER_DIP = 0.9;
const GLIDE_STEP_MS = 1000 / 60;

const within = (r: { x: number; y: number; width: number; height: number }, x: number, y: number, slop = 0) =>
  x >= r.x - slop && x < r.x + r.width + slop && y >= r.y - slop && y < r.y + r.height + slop;

export class DesktopPanel implements FollowPanel {
  readonly pointer = new PushSource('pointer');
  readonly visibility = new PushSource('visibility');
  readonly anchor = new PushSource('anchor');
  isShown = false;
  /** The last mouse down in a region (epoch ms), for StackDecisions' gesture. */
  lastRegionClick: number | null = null;
  /** The last keyboard activation (Enter/Space) on a stack card (epoch ms), for StackDecisions' gesture. */
  lastKeyActivation: number | null = null;
  /** Called on each show or hide. */
  onVisibility: () => void = () => {};
  /** The panel lost the keyboard. */
  onBlur: () => void = () => {};
  /** A drag by a drag region ended away from where it began; the panel's frame then. */
  onUserMoved: (frame: Rect) => void = () => {};
  /** A double click in a drag region. */
  onResetOffset: () => void = () => {};
  private readonly o: PanelOptions;
  private win: BrowserWindow | null = null;
  /** Drops the request for a window not yet come; null while none waits. */
  private waiting: Cancel | null = null;
  /** The page's crashes (epoch ms) since the panel was last stopped. */
  private crashes: number[] = [];
  private preferredSize: { w: number; h: number } | null = null;
  private regions: Region[] = [];
  private regionsKey = '';
  private glass: Rect[] = [];
  private awaitingFrame = false;
  private frozen = false;
  private thawFrom: number | null = null;
  private pointerOutside = false;
  private pressedInRegion = false;
  private ignoring = true;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private alive = false;
  /** Command panels only accept regions while their owner has opened a command. */
  private commandRequested = false;
  /** `takeKey` came while hidden: the panel takes key when it shows. */
  private keyOnShow = false;
  /** The frame the owner last gave it, or the user dragged it to. */
  private frame: Rect | null = null;
  /** The pointer and the frame as the running drag by a drag region began; null while none runs. */
  private drag: { pointer: { x: number; y: number }; from: Rect } | null = null;
  /** A left press in a drag region that is no drag yet: where it was in the page, and the pointer then. */
  private press: { x: number; y: number; pointer: { x: number; y: number } } | null = null;
  /** The panel is sending a press that did not travel to the page. */
  private replaying = false;
  private lastPollKey: string | null = null;
  private glideTimer: ReturnType<typeof setInterval> | null = null;
  /** The cut-out path in the page now, and its insertCSS key. */
  private clipPath = '';
  private clipCss: Promise<string> | null = null;

  constructor(options: PanelOptions) {
    this.o = options;
  }

  /** It has its window or waits for it. */
  get loaded(): boolean { return this.win !== null || this.waiting !== null; }
  get isFrozen(): boolean { return this.frozen; }
  get isKey(): boolean { return !!this.win && !this.win.isDestroyed() && this.win.isFocused(); }
  get isDragging(): boolean { return this.drag !== null; }
  get contentSize(): { w: number; h: number } | null { return this.preferredSize; }

  /** `p` (placement space) is in the frame the panel shows at; false while it is not placed. */
  contains(p: { x: number; y: number }): boolean {
    const f = this.frame;
    return this.isShown && !this.awaitingFrame && f !== null && boxContains(f, p);
  }

  /** `p` (placement space) in the page's CSS px from its top-left; null while the panel is not placed. */
  pagePoint(p: { x: number; y: number }): { x: number; y: number } | null {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.isShown || this.awaitingFrame) return null;
    const b = win.getBounds(), d = this.o.toDip({ x: p.x, y: p.y, w: 0, h: 0 });
    return { x: d.x - b.x, y: d.y - b.y };
  }

  /** Around the bounds of the page's cards. */
  get cardInsets(): CardInsets | null {
    const size = this.preferredSize, first = this.glass[0];
    if (!size || !first) return null;
    return insetsOf(this.glass.slice(1).reduce(boxUnion, first), size);
  }

  /** Loads the page hidden; it shows once it has something to show. */
  start(): void {
    if (this.loaded) {
      if (!this.isShown) this.reapWhenIdle();
      return;
    }
    // A page gone more than CRASH_RELOADS times within CRASH_WINDOW_MS is not made again until fewer are; the crash logged it.
    const now = Date.now();
    if (this.crashes.filter((t) => now - t < CRASH_WINDOW_MS).length > CRASH_RELOADS) return;
    this.reapWhenIdle();
    let taken = false;
    const cancel = this.o.makeWindow((win, loading) => {
      taken = true;
      this.waiting = null;
      this.attach(win, loading);
    });
    if (!taken) this.waiting = cancel;
  }

  /** Takes `win` for the panel. A window opened by a page runs its preload at once, which asks for its bridge: the page
   *  is registered before this returns. */
  private attach(win: BrowserWindow, loading: boolean): void {
    this.win = win;
    const contents = win.webContents, id = contents.id, group = this.o.group;
    const page = pageSessionFor(contents);
    this.o.register(contents, page);
    if (this.o.guard) guardWebContents(contents, 'stack', this.o.guard, group && ((url) => group.opens(contents, url)));
    contents.on('did-start-navigation', (e) => {
      if (!e.isMainFrame || e.isSameDocument) return;
      page.end();
      this.alive = false;
    });
    // A new document has none of the old one's inserted CSS.
    contents.on('dom-ready', () => {
      this.clipPath = '';
      this.clipCss = null;
    });
    // A crashed page loads again; until it reports regions and the owner's frame, the panel is hidden. A window whose page
    // crashes more than CRASH_RELOADS times within CRASH_WINDOW_MS stays blank until it is reaped or made again (a group's
    // window is closed until made again).
    contents.on('render-process-gone', () => {
      page.end();
      this.alive = false;
      this.clearRegions();
      this.drag = this.press = null;
      this.lastRegionClick = null;
      this.lastKeyActivation = null;
      this.keyOnShow = false;
      this.commandRequested = false;
      this.hide('page gone');
      const now = Date.now();
      const crashes = this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      // Loaded again in place, a group's page would get a process of its own: its window is made again through the group.
      if (group) win.destroy();
      if (crashes.length > CRASH_RELOADS) return this.desk(`page gone ${crashes.length} times in ${CRASH_WINDOW_MS / 1000} s, not loaded again`);
      if (group) this.start();
      else if (!win.isDestroyed()) void win.loadURL(this.o.url);
    });
    // A left mouse down in a drag region does not reach the page: once the pointer travels past DRAG_SLOP it drags the panel
    // until the mouse up; released before, it reaches the page as a click where it was pressed.
    contents.on('before-mouse-event', (e, mouse) => {
      if (this.replaying) return;
      if (mouse.type === 'mouseDown' && mouse.button === 'left') {
        this.mouseDown(mouse.x, mouse.y);
        if (this.regions.some((r) => r.drag && within(r, mouse.x, mouse.y))) {
          e.preventDefault();
          if (mouse.clickCount === 2) this.onResetOffset();
          else this.press = { x: mouse.x, y: mouse.y, pointer: this.o.mouse() };
        }
      }
      if (mouse.type === 'mouseMove') {
        const press = this.press, p = this.o.mouse();
        if (press && Math.hypot(p.x - press.pointer.x, p.y - press.pointer.y) > DRAG_SLOP) {
          this.press = null;
          this.dragBegan(press.pointer);
        }
        if (this.drag) {
          e.preventDefault();
          this.dragMoved();
        }
      }
      if (mouse.type === 'mouseUp') {
        this.pressedInRegion = false;
        const press = this.press;
        this.press = null;
        if (this.drag) {
          e.preventDefault();
          this.dragEnded();
        } else if (press) {
          e.preventDefault();
          this.click(contents, press);
        }
      }
    });
    contents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && !input.isAutoRepeat && (input.key === 'Enter' || input.key === ' ' || input.key === 'Spacebar')) {
        if (this.regions.length > 0) this.lastKeyActivation = Date.now();
      }
    });
    // Unfocusable but while it takes key: a key panel that hides would hand the keyboard to another panel, not back.
    win.setFocusable(false);
    win.on('blur', () => {
      if (!win.isDestroyed()) win.setFocusable(false);
      this.onBlur();
    });
    win.on('closed', () => {
      page.end();
      this.o.unregister(id);
      this.win = null;
      this.resetWindow();
    });
    if (!loading) void win.loadURL(this.o.url);
  }

  stop(): void {
    this.waiting?.();
    this.waiting = null;
    this.crashes = [];
    this.win?.destroy();
    this.resetWindow();
    this.win = null;
  }

  private resetWindow(): void {
    this.endGlide();
    if (this.hideTimer !== null) clearTimeout(this.hideTimer);
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.hideTimer = this.idleTimer = null;
    this.isShown = this.awaitingFrame = this.alive = this.keyOnShow = this.commandRequested = false;
    this.ignoring = true;
    this.frame = this.preferredSize = null;
    this.clearRegions();
  }

  private reapWhenIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isShown) return;
      if (this.o.keep?.()) this.reapWhenIdle();
      else this.stop();
    }, this.isCommand ? COMMAND_IDLE_WINDOW_MS : IDLE_WINDOW_MS);
  }

  /** The page subscribed to `op`. */
  markAlive(op: string): void {
    if (op !== this.o.aliveOn || this.alive) return;
    this.alive = true;
    this.desk(`alive ${op}`);
  }

  /** `window.setInteractiveRegions`: more than `MAX_REGIONS` rects or a non-finite one drops the call. */
  setInteractiveRegions(regions: Region[], glass: Rect[]): void {
    if (this.isCommand && !this.commandRequested) return;
    if (regions.length > MAX_REGIONS) return;
    const finite = (v: number[]) => v.every(Number.isFinite);
    if (!regions.every((r) => finite([r.x, r.y, r.width, r.height])) || !glass.every((g) => finite([g.x, g.y, g.w, g.h]))) return;
    this.regions = regions.filter((r) => r.width > 0 && r.height > 0);
    this.regionsKey = this.regions.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(';');
    this.glass = glass;
    this.updateShown();
    if (this.isShown) this.poll();
  }

  /** `window.setContentSize`: a change under `SIZE_STEP` is dropped; the owner's next `setFrame` takes it. */
  setContentSize(size: { w: number; h: number }): void {
    const old = this.preferredSize;
    if (old && Math.abs(old.w - size.w) < SIZE_STEP && Math.abs(old.h - size.h) < SIZE_STEP) return;
    const text = (s: { w: number; h: number }) => `${Math.round(s.w)}x${Math.round(s.h)}`;
    if (!old || text(old) !== text(size)) this.desk(`${old ? 'content size' : 'first content size'} ${text(size)}`);
    this.preferredSize = size;
  }

  /** `window.close`: hides the panel; the command panel shows again with its next layer's regions. */
  close(): void {
    if (this.isCommand) {
      this.commandRequested = false;
      this.keyOnShow = false;
      this.clearRegions();
    }
    this.hide('window.close');
  }

  /** Makes the panel key for a command the app started, with no click needed; a hidden panel takes key when it shows. */
  takeKey(): void {
    if (!this.loaded) this.start();
    if (this.isCommand) this.commandRequested = true;
    if (this.isShown && !this.awaitingFrame) this.makeKey();
    else this.keyOnShow = true;
  }

  /** `window.releaseKey`: the command panel hides; the others are ordered out and straight back in, which gives up key
   *  without activating another window. */
  releaseKey(): void {
    this.keyOnShow = false;
    if (this.isCommand) {
      this.commandRequested = false;
      this.clearRegions();
      this.hide('releaseKey');
    } else if (this.isShown && !this.awaitingFrame && this.win && !this.win.isDestroyed()) {
      this.win.hide();
      this.win.showInactive();
    }
  }

  private get isCommand(): boolean { return COMMAND_ROUTES.has(this.o.route); }

  /** A panel window's `focus` keys it without activating the app. */
  private makeKey(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.setFocusable(true);
    this.win.focus();
  }

  private clearRegions(): void {
    this.regions = [];
    this.regionsKey = '';
    this.glass = [];
    this.lastPollKey = null;
  }

  /** Places the panel for its owner; a panel waiting to be shown lands at once and then shows. */
  move(frame: Rect, animated: boolean): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const bounds = this.o.toDip(frame), from = this.frame;
    this.endGlide();
    if (this.awaitingFrame) {
      this.frame = frame;
      this.awaitingFrame = false;
      win.setBounds(bounds, false);
      this.poll();
      win.showInactive();
      if (this.keyOnShow) {
        this.keyOnShow = false;
        this.makeKey();
      }
      return;
    }
    if (animated && from) this.glide(win, from, frame);
    else {
      this.frame = frame;
      win.setBounds(bounds, false);
    }
    if (this.isShown) this.poll();
  }

  /** Eases the window from `from` to `to`, one setBounds per step; `frame` is where it shows, and a frozen panel waits
   *  only to move at its own size. */
  private glide(win: BrowserWindow, from: Rect, to: Rect): void {
    const a = this.o.toDip(from), b = this.o.toDip(to);
    // The page lays out at its new size at once and a key panel stays frozen while it is open: a held resize cuts the page.
    const waits = a.width === b.width && a.height === b.height;
    let start = performance.now(), last = start;
    const ms = GLIDE_MS_PER_DIP * Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y), Math.abs(b.width - a.width), Math.abs(b.height - a.height));
    this.glideTimer = setInterval(() => {
      if (win.isDestroyed()) return this.endGlide();
      const now = performance.now(), held = waits && this.frozen;
      if (held) start += now - last;
      last = now;
      if (held) return;
      const t = ms > 0 ? Math.min(1, (now - start) / ms) : 1, k = t * t * (3 - 2 * t);
      const at = (p: number, q: number) => Math.round(p + (q - p) * k);
      this.frame = t === 1 ? to : { x: at(from.x, to.x), y: at(from.y, to.y), w: at(from.w, to.w), h: at(from.h, to.h) };
      win.setBounds(this.o.toDip(this.frame), false);
      if (t === 1) this.endGlide();
    }, GLIDE_STEP_MS);
  }

  private endGlide(): void {
    if (this.glideTimer) clearInterval(this.glideTimer);
    this.glideTimer = null;
  }

  pushAnchor(anchor: AnchorPayload): void {
    this.anchor.send(anchor);
  }

  /** One pointer poll from the owner's clock; none while hidden. */
  tick(cursor?: { x: number; y: number }): void {
    if (this.isShown) this.poll(cursor);
  }

  /** Sets click-through from the pointer and pushes `window.onPointer` and the frozen state on change. */
  private poll(cursor?: { x: number; y: number }): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds(), m = cursor ?? this.o.cursor(), passAll = this.o.passAll();
    const holes = this.holes(b);
    this.clip(win.webContents, holes);
    const keyNow = `${m.x},${m.y},${b.x},${b.y},${b.width},${b.height},${this.regionsKey},${this.isKey ? 1 : 0},${this.pressedInRegion ? 1 : 0},${passAll ? 1 : 0},${this.clipPath}`;
    if (keyNow === this.lastPollKey && this.thawFrom === null) return;
    this.lastPollKey = keyNow;
    const x = m.x - b.x, y = m.y - b.y;
    const inside = this.regions.some((r) => within(r, x, y)) && !holes.some((h) => within(h, x, y));
    const interactive = !passAll && (inside || this.pressedInRegion);
    if (this.ignoring === interactive) {
      this.ignoring = !interactive;
      win.setIgnoreMouseEvents(!interactive, { forward: true });
    }
    const inPanel = x >= 0 && y >= 0 && x < b.width && y < b.height;
    if (inPanel || !this.pointerOutside) this.pointer.send({ x, y, inside });
    this.pointerOutside = !inPanel;
    const hold = this.isKey || this.regions.some((r) => within(r, x, y, FREEZE_SLOP)) || (this.frozen && this.pressedInRegion);
    if (hold) {
      this.thawFrom = null;
      if (this.frozen) return;
      this.frozen = true;
    } else if (this.frozen) {
      const since = this.thawFrom ?? Date.now();
      this.thawFrom = since;
      if (Date.now() - since < THAW_DELAY_MS) return;
      this.thawFrom = null;
      this.frozen = false;
      this.lastPollKey = null;
    }
  }

  /** The parts of the window `b` (DIPs) under `covers`, in its page's CSS px from its top-left. */
  private holes(b: Rectangle): { x: number; y: number; width: number; height: number }[] {
    return (this.o.covers?.() ?? []).flatMap((c) => {
      const d = this.o.toDip(c);
      const x = Math.max(d.x - b.x, 0), y = Math.max(d.y - b.y, 0);
      const width = Math.min(d.x + d.width - b.x, b.width) - x, height = Math.min(d.y + d.height - b.y, b.height) - y;
      return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
    });
  }

  /** Cuts the page out under `holes`, as her renderer cuts her out under the same windows. */
  private clip(contents: WebContents, holes: { x: number; y: number; width: number; height: number }[]): void {
    // Under evenodd two overlapping holes would show again where they overlap: they go in as disjoint bands.
    const ys = [...new Set(holes.flatMap((h) => [h.y, h.y + h.height]))].sort((a, b) => a - b);
    let path = '';
    for (let j = 1; j < ys.length; j += 1) {
      const top = ys[j - 1]!, h = ys[j]! - top;
      const runs = holes.filter((r) => r.y <= top && r.y + r.height > top).map((r) => [r.x, r.x + r.width] as const).sort((a, b) => a[0] - b[0]);
      for (let i = 0; i < runs.length;) {
        const lo = runs[i]![0];
        let hi = runs[i]![1];
        for (i += 1; i < runs.length && runs[i]![0] <= hi; i += 1) hi = Math.max(hi, runs[i]![1]);
        path += `M${lo} ${top}h${hi - lo}v${h}h${lo - hi}Z`;
      }
    }
    if (path === this.clipPath) return;
    this.clipPath = path;
    const old = this.clipCss;
    this.clipCss = path ? contents.insertCSS(`html { clip-path: path(evenodd, 'M0 0H99999V99999H0Z${path}') !important; }`).catch((e: unknown) => {
      this.desk(`clip-path insert failed: ${e instanceof Error ? e.message : String(e)}`);
      return '';
    }) : null;
    if (old) void old.then((key) => contents.removeInsertedCSS(key))
      .catch((e: unknown) => this.desk(`clip-path remove failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** `pointer`: where the pointer was at the press. */
  private dragBegan(pointer: { x: number; y: number }): void {
    this.endGlide();
    this.drag = this.frame && { pointer, from: this.frame };
  }

  /** A left click at `at` (the page's CSS px); Electron emits `before-mouse-event` for each before `sendInputEvent` returns. */
  private click(contents: WebContents, at: { x: number; y: number }): void {
    this.replaying = true;
    try {
      for (const type of ['mouseDown', 'mouseUp'] as const) contents.sendInputEvent({ type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
    } finally {
      this.replaying = false;
    }
  }

  /** The panel moved by the pointer's travel since the drag began. */
  private dragMoved(): void {
    const d = this.drag, win = this.win;
    if (!d || !win || win.isDestroyed()) return;
    const p = this.o.mouse();
    this.frame = { ...d.from, x: d.from.x + p.x - d.pointer.x, y: d.from.y + p.y - d.pointer.y };
    win.setBounds(this.o.toDip(this.frame), false);
  }

  private dragEnded(): void {
    const d = this.drag, f = this.frame;
    this.drag = null;
    if (d && f && (f.x !== d.from.x || f.y !== d.from.y)) this.onUserMoved(f);
  }

  private mouseDown(x: number, y: number): void {
    if (!this.regions.some((r) => within(r, x, y))) return;
    this.lastRegionClick = Date.now();
    this.pressedInRegion = true;
  }

  private updateShown(): void {
    const wanted = this.win !== null && this.regions.length > 0;
    if (wanted) {
      if (this.idleTimer !== null) clearTimeout(this.idleTimer);
      this.idleTimer = null;
      if (this.hideTimer) clearTimeout(this.hideTimer);
      this.hideTimer = null;
      if (this.isShown) return;
      this.awaitingFrame = true;
      this.isShown = true;
      this.desk(`shown (regions ${this.regions.length})`);
      this.visibility.send(true);
      this.onVisibility();
    } else if (this.isShown && !this.hideTimer) {
      this.hideTimer = setTimeout(() => this.hide('no content'), HIDE_DELAY_MS);
    }
  }

  private hide(reason: string): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    if (!this.isShown) return;
    this.desk(`hidden (${reason})`);
    this.endGlide();
    this.win?.hide();
    // Its next layer is placed before it shows.
    if (this.isCommand && this.win) this.win.setBounds({ ...this.win.getBounds(), width: CLOSED_SIZE, height: CLOSED_SIZE }, false);
    this.awaitingFrame = false;
    this.isShown = false;
    if (!this.ignoring) this.win?.setIgnoreMouseEvents(true, { forward: true });
    this.ignoring = true;
    this.pressedInRegion = false;
    this.drag = this.press = null;
    this.frozen = false;
    this.thawFrom = null;
    this.visibility.send(false);
    this.reapWhenIdle();
    this.onVisibility();
  }

  /** One `desk:` line naming this panel. */
  private desk(line: string): void {
    this.o.log(`desk: ${this.o.route.slice(1)} ${line}`);
  }
}
