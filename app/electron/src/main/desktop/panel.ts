import type { BrowserWindow, Rectangle, WebContents } from 'electron';
import type { FollowPanel, MoveBy } from '../../common/desktop-follow.ts';
import { type AnchorPayload, type CardInsets, insetsOf, type PanelKind } from '../../common/desktop-layout.ts';
import type { Cancel, PageSession } from '../../common/page.ts';
import { windowPage } from '../page-session.ts';
import { boxContains, boxUnion } from '../../common/c3.ts';
import type { Point, Rect } from '../../common/placement.ts';
import { PushSource } from '../../common/push.ts';
import { within } from '../interactive-overlay.ts';
import { traits } from '../platform/index.ts';
import { guardWebContents, type WebGuardPorts } from '../web-guard.ts';
import type { PanelGroup } from './group.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

export interface Region { x: number; y: number; width: number; height: number; drag: boolean }

/** The desktop blurred under the page: its box and opacity, and the box that shows of it while the card grows. */
export interface Blur extends Rectangle { alpha: number; clip: Rectangle & { radius: number } }

export interface PanelOptions {
  kind: PanelKind;
  /** It takes no pointer, and one near it holds nothing still. */
  inert?: boolean;
  url: string;
  group: Pick<PanelGroup, 'request' | 'opens'>;
  keep?(): boolean;
  /** Its page is not loaded yet while this holds: the time of what it shows would run unseen. */
  waits?(): boolean;
  toDip(r: Rect): Rectangle;
  cursor(): Point;
  mouse(): Point;
  passAll(): boolean;
  appHidden(): boolean;
  register(contents: WebContents, page: PageSession): void;
  unregister(id: number): void;
  log(line: string): void;
  guard: WebGuardPorts;
  platform?: ShellPlatform;
  covers?(): Rect[];
  /** Draws `blur` under the page without its `holes`; null takes it away. */
  blur?(win: BrowserWindow, blur: Blur | null, holes: Rectangle[]): void;
}

const FREEZE_SLOP = 12;
/** Points round her regions: a pointer that came within the first is forwarded until it is out of the second (`Traits.forwardHooksMouse`).
 *  Between two ticks it must not get from outside the first to a click: that click would go to the window behind. */
const FORWARD_NEAR = 200, FORWARD_FAR = 240;
const HIDE_DELAY_MS = 1000;
const IDLE_WINDOW_MS = 12_000;
/** The wheel and the console open often. */
const COMMAND_IDLE_WINDOW_MS = 10 * 60_000;
const THAW_DELAY_MS = 400;
const CRASH_RELOADS = 3;
const CRASH_WINDOW_MS = 60_000;
const SIZE_STEP = 2;
/** Points. */
const DRAG_SLOP = 4;
const CLOSED_SIZE = 100;
/** ms per DIP of the largest change. macOS's own animated setBounds blocks the main process for its whole length. */
const GLIDE_MS_PER_DIP = 0.9;
const GLIDE_STEP_MS = 1000 / 60;
/** As long as base.css's transition of the page's opacity. */
const FADE_MS = 120;

export class DesktopPanel implements FollowPanel {
  readonly pointer = new PushSource('pointer');
  /** Not replayed: a page loaded for an open would take the hide before it as its own. */
  readonly visibility = new PushSource('visibility', { replay: false });
  readonly anchor = new PushSource('anchor');
  isShown = false;
  /** Has content while the user hides the app: a window shown now would bring the whole app back. */
  isHeld = false;
  /** Started, its page not asked for while `waits` holds. */
  isPutOff = false;
  onVisibility: () => void = () => {};
  onBlur: () => void = () => {};
  onUserMoved: (frame: Rect) => void = () => {};
  onResetOffset: () => void = () => {};
  private readonly o: PanelOptions;
  private win: BrowserWindow | null = null;
  private waiting: Cancel | null = null;
  private crashes: number[] = [];
  private preferredSize: { w: number; h: number } | null = null;
  private regions: Region[] = [];
  private regionsKey = '';
  private glass: Rect[] = [];
  private blur: Blur | null = null;
  private awaitingFrame = false;
  private pageFailed = false;

  get failed(): boolean { return this.pageFailed; }
  get presented(): boolean { return this.isShown && !this.awaitingFrame; }
  private frozen = false;
  private thawFrom: number | null = null;
  private pointerOutside = false;
  private pressedInRegion = false;
  /** Whether clicks pass through, `'forward'` with the pointer's moves forwarded; null while it is hidden, and when something else may have changed it. */
  private ignoring: boolean | 'forward' | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private commandRequested = false;
  private keyOnShow = false;
  frame: Rect | null = null;
  private drag: { pointer: Point; from: Rect } | null = null;
  private press: { x: number; y: number; pointer: Point } | null = null;
  private replaying = false;
  private lastPollKey: string | null = null;
  private glideTimer: ReturnType<typeof setInterval> | null = null;
  /** Where the running glide ends. */
  private glideTo: Rect | null = null;
  /** The page is out while it changes its place. */
  private faded: { css: Promise<string>; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private clipPath = '';
  private clipCss: Promise<string> | null = null;

  constructor(options: PanelOptions) {
    this.o = options;
  }

  get kind(): PanelKind { return this.o.kind; }
  get loaded(): boolean { return this.win !== null || this.waiting !== null; }
  get isFrozen(): boolean { return this.frozen; }
  get isKey(): boolean { return !!this.win && !this.win.isDestroyed() && this.win.isFocused(); }
  get isDragging(): boolean { return this.drag !== null; }
  get contentSize(): { w: number; h: number } | null { return this.preferredSize; }

  contains(p: Point): boolean {
    const f = this.frame;
    return this.isShown && !this.awaitingFrame && f !== null && boxContains(f, p);
  }

  /** What the user can click in it lies under `p`. */
  takes(p: Point): boolean {
    const at = this.pagePoint(p);
    return at !== null && this.o.inert !== true && !this.o.passAll() && this.hits(at.x, at.y, this.holes(this.win!.getBounds()));
  }

  private hits(x: number, y: number, holes: Rectangle[]): boolean {
    return !this.faded && this.regions.some((r) => within(r, x, y)) && !holes.some((h) => within(h, x, y));
  }

  pagePoint(p: Point): Point | null {
    const win = this.win;
    if (!win || win.isDestroyed() || !this.isShown || this.awaitingFrame) return null;
    const b = win.getBounds(), d = this.dip(p);
    return { x: d.x - b.x, y: d.y - b.y };
  }

  private dip(p: Point): Point { return this.o.toDip({ ...p, w: 0, h: 0 }); }

  get cardInsets(): CardInsets | null {
    const size = this.preferredSize, first = this.glass[0];
    if (!size || !first) return null;
    return insetsOf(this.glass.slice(1).reduce(boxUnion, first), size);
  }

  get clicks(): CardInsets[] {
    const size = this.preferredSize;
    return size ? this.regions.map((r) => insetsOf({ x: r.x, y: r.y, w: r.width, h: r.height }, size)) : [];
  }

  start(): void {
    if (this.loaded) {
      if (!this.isShown) this.reapWhenIdle();
      return;
    }
    const now = Date.now();
    if (this.crashes.filter((t) => now - t < CRASH_WINDOW_MS).length > CRASH_RELOADS) return;
    this.reapWhenIdle();
    if (this.o.waits?.()) {
      this.isPutOff = true;
      this.waiting = () => { this.isPutOff = false; };
    } else this.load();
  }

  private load(): void {
    let taken = false;
    const cancel = this.o.group.request(this.o.kind, this.o.url, (win, loading) => {
      taken = true;
      this.waiting = null;
      this.attach(win, loading);
    });
    if (!taken) this.waiting = cancel;
  }

  /** A window opened by a page asks for its bridge at once: the page is registered before this returns. */
  private attach(win: BrowserWindow, loading: boolean): void {
    this.win = win;
    const contents = win.webContents, id = contents.id, group = this.o.group;
    const page = windowPage(win);
    this.o.register(contents, page);
    guardWebContents(contents, 'stack', this.o.guard, (url) => group.opens(contents, url));
    // A new document has none of the old one's inserted CSS.
    contents.on('dom-ready', () => {
      this.clipPath = '';
      this.clipCss = null;
    });
    const failed = (reason: string) => {
      if (this.win !== win || win.isDestroyed()) return;
      this.pageFailed = true;
      this.desk(reason);
    };
    contents.on('did-fail-load', (_event, code, _message, _url, mainFrame) => {
      if (mainFrame && code !== -3) failed(`load failed (${code})`);
    });
    contents.on('preload-error', () => failed('preload failed'));
    contents.on('render-process-gone', () => {
      failed('page gone');
      this.clearRegions();
      // One that has shown stays closed: who opened it is told of the hide.
      const asked = this.commandRequested && !this.isShown;
      this.keyOnShow = this.commandRequested = false;
      this.hide('page gone');
      const now = Date.now();
      const crashes = this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
      // Loaded again in place, the page would get a process of its own.
      win.destroy();
      if (crashes.length > CRASH_RELOADS) return this.desk(`page gone ${crashes.length} times in ${CRASH_WINDOW_MS / 1000} s, not loaded again`);
      this.start();
      if (asked) this.takeKey();
    });
    // A left press in a drag region drags past DRAG_SLOP; released before, it reaches the page as a click.
    contents.on('before-mouse-event', (e, mouse) => {
      if (this.replaying) return;
      if (mouse.type === 'mouseDown' && mouse.button === 'left') {
        if (this.regions.some((r) => within(r, mouse.x, mouse.y))) this.pressedInRegion = true;
        if (this.regions.some((r) => r.drag && within(r, mouse.x, mouse.y))) {
          e.preventDefault();
          if (mouse.clickCount === 2) this.onResetOffset();
          else this.press = { x: mouse.x, y: mouse.y, pointer: this.o.mouse() };
        }
      }
      if (mouse.type === 'mouseMove') {
        // One let go elsewhere sends the page no release.
        if (mouse.modifiers?.includes('leftbuttondown') === false) {
          this.pressedInRegion = false;
          this.press = null;
          if (this.drag) this.dragEnded();
        }
        const press = this.press;
        if (press) {
          const from = this.dip(press.pointer), to = this.dip(this.o.mouse());
          if (Math.hypot(to.x - from.x, to.y - from.y) > DRAG_SLOP) {
            this.press = null;
            this.dragBegan(press.pointer);
          }
        }
        if (this.drag) {
          e.preventDefault();
          this.dragMoved();
        }
        // Forwarded moves come while clicks pass through: at the next poll, a quick click would already have gone to the window behind.
        if (this.isShown && this.regions.some((r) => within(r, mouse.x, mouse.y)) === (this.ignoring !== false)) this.poll();
      }
      if (mouse.type === 'mouseUp' && mouse.button === 'left') {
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
    // Unfocusable but while it takes key: a key panel that hides would hand the keyboard to another panel.
    win.setFocusable(false);
    win.on('blur', () => {
      if (this.win !== win || win.isDestroyed()) return;
      win.setFocusable(false);
      this.onBlur();
    });
    win.on('closed', () => {
      this.o.unregister(id);
      if (this.win !== win) return;
      this.win = null;
      this.resetWindow();
    });
    if (!loading) win.loadURL(this.o.url).catch(() => failed('load failed'));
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
    this.isShown = this.isHeld = this.awaitingFrame = this.keyOnShow = this.commandRequested = false;
    this.ignoring = null;
    this.pageFailed = false;
    this.letGo();
    this.frame = this.preferredSize = null;
    this.clearRegions();
  }

  /** No press, no drag and no layout held for the pointer. */
  private letGo(): void {
    this.pressedInRegion = this.frozen = false;
    this.drag = this.press = null;
    this.thawFrom = null;
  }

  private reapWhenIdle(): void {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.isShown) return;
      if (this.isHeld || this.o.keep?.()) this.reapWhenIdle();
      else this.stop();
    }, this.isCommand ? COMMAND_IDLE_WINDOW_MS : IDLE_WINDOW_MS);
  }

  setInteractiveRegions(regions: Region[], glass: Rect[]): void {
    if (this.isCommand && !this.commandRequested) return;
    this.regions = regions.filter((r) => r.width > 0 && r.height > 0);
    this.regionsKey = this.regions.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(';');
    // The layout asks for the room of the last card while the page draws nothing.
    if (this.regions.length > 0) this.glass = glass;
    this.updateShown();
    if (this.isShown) this.poll();
  }

  setBlur(blur: Blur | null): void {
    const win = this.win, drawn = this.blur !== null;
    this.blur = blur;
    const seen = this.faded ? null : blur;
    if (win && !win.isDestroyed() && (blur || drawn)) this.o.blur?.(win, seen, seen ? this.holes(win.getBounds()) : []);
  }

  setContentSize(size: { w: number; h: number }, failed = false): void {
    if (this.pageFailed !== failed) this.desk(failed ? 'error panel' : 'page recovered');
    this.pageFailed = failed;
    const old = this.preferredSize;
    if (old && Math.abs(old.w - size.w) < SIZE_STEP && Math.abs(old.h - size.h) < SIZE_STEP) return;
    this.desk(`${old ? 'content size' : 'first content size'} ${Math.round(size.w)}x${Math.round(size.h)}`);
    this.preferredSize = size;
  }

  close(): void {
    if (this.isCommand) {
      this.commandRequested = false;
      this.keyOnShow = false;
      this.clearRegions();
    }
    this.hide('window.close');
  }

  takeKey(): void {
    if (!this.loaded) this.start();
    if (this.isCommand) this.commandRequested = true;
    if (this.isShown && !this.awaitingFrame) this.makeKey();
    else this.keyOnShow = true;
  }

  /** The others are ordered out and back in, which gives up key without activating another window. */
  releaseKey(): void {
    if (this.isCommand) return this.close();
    this.keyOnShow = false;
    if (this.isShown && !this.awaitingFrame && this.win && !this.win.isDestroyed() && !this.o.appHidden()) {
      // Hidden during a press, the page may never get its release.
      this.pressedInRegion = false;
      this.win.hide();
      this.win.showInactive();
    }
  }

  private get isCommand(): boolean { return this.o.kind === 'cmd' || this.o.kind === 'console'; }

  private makeKey(): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.setFocusable(true);
    this.win.focus();
  }

  private clearRegions(): void {
    this.regions = [];
    this.regionsKey = '';
    this.glass = [];
    this.setBlur(null);
    this.lastPollKey = null;
  }

  move(frame: Rect, by: MoveBy): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (this.faded || (by === 'set' && this.glideTimer)) {
      this.glideTo = frame;
      return;
    }
    const bounds = this.o.toDip(frame), from = this.frame;
    this.endGlide();
    if (this.awaitingFrame) {
      this.frame = frame;
      this.awaitingFrame = false;
      win.setBounds(bounds, false);
      this.poll();
      // Else the key moves the page's focus from the field to the first element that takes it, as a scrolled log.
      if (this.keyOnShow) win.webContents.focus();
      win.showInactive();
      this.desk(`shown (regions ${this.regions.length})`);
      if (this.keyOnShow) {
        this.keyOnShow = false;
        this.makeKey();
      }
      return;
    }
    if (by === 'fade' && from) this.fade(win, frame);
    else if (by === 'glide' && from) this.glide(win, from, frame);
    else {
      this.frame = frame;
      win.setBounds(bounds, false);
    }
    if (this.isShown) this.poll();
  }

  private glide(win: BrowserWindow, from: Rect, to: Rect): void {
    const a = this.o.toDip(from), b = this.o.toDip(to);
    // The page lays out at its new size at once: a held resize would cut it.
    const waits = a.width === b.width && a.height === b.height;
    let start = performance.now(), last = start;
    this.glideTo = to;
    const ms = GLIDE_MS_PER_DIP * Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y), Math.abs(b.width - a.width), Math.abs(b.height - a.height));
    this.glideTimer = setInterval(() => {
      if (win.isDestroyed()) return this.endGlide();
      const end = this.glideTo!, now = performance.now(), held = waits && this.frozen;
      if (held) start += now - last;
      last = now;
      if (held) return;
      const t = ms > 0 ? Math.min(1, (now - start) / ms) : 1, k = t * t * (3 - 2 * t);
      const at = (p: number, q: number) => Math.round(p + (q - p) * k);
      this.frame = t === 1 ? end : { x: at(from.x, end.x), y: at(from.y, end.y), w: at(from.w, end.w), h: at(from.h, end.h) };
      win.setBounds(this.o.toDip(this.frame), false);
      if (t === 1) this.endGlide();
    }, GLIDE_STEP_MS);
  }

  /** Out here, in at `glideTo`, which later moves set. */
  private fade(win: BrowserWindow, to: Rect): void {
    const contents = win.webContents;
    this.glideTo = to;
    const css = contents.insertCSS('html { opacity: 0 !important; }').catch((e: unknown) => {
      this.desk(`fade failed: ${errorText(e)}`);
      return '';
    });
    const faded: NonNullable<typeof this.faded> = this.faded = { css, timer: null };
    void css.then(() => {
      if (this.faded !== faded) return;
      faded.timer = setTimeout(() => {
        this.frame = this.glideTo!;
        win.setBounds(this.o.toDip(this.frame), false);
        this.endFade();
        if (this.isShown) this.poll();
      }, FADE_MS);
    });
    this.setBlur(this.blur);
  }

  private endFade(): void {
    const { faded, win } = this;
    if (!faded) return;
    if (faded.timer) clearTimeout(faded.timer);
    this.faded = null;
    if (!win || win.isDestroyed()) return;
    const contents = win.webContents;
    void faded.css.then((key) => key && !contents.isDestroyed() ? contents.removeInsertedCSS(key) : undefined)
      .catch((e: unknown) => this.desk(`fade in failed: ${errorText(e)}`));
    this.setBlur(this.blur);
  }

  private endGlide(): void {
    if (this.glideTimer) clearInterval(this.glideTimer);
    this.glideTimer = null;
    this.endFade();
  }

  pushAnchor(anchor: AnchorPayload): void {
    this.anchor.send(anchor);
  }

  tick(cursor?: Point): void {
    if (this.isPutOff && !this.o.waits!()) {
      this.isPutOff = false;
      this.load();
    }
    if (this.isHeld) this.updateShown();
    if (this.isShown) this.poll(cursor);
  }

  /** The helper changed the click-through of windows for a step of hers: it is set again. */
  setClicksAgain(): void {
    if (!this.isShown) return;
    this.ignoring = null;
    this.lastPollKey = null;
    this.poll();
  }

  private poll(cursor?: Point): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds(), m = cursor ?? this.o.cursor(), passAll = this.o.inert === true || this.o.passAll();
    const holes = this.holes(b), regions = this.faded ? [] : this.regions;
    this.clip(win.webContents, holes);
    const keyNow = `${m.x},${m.y},${b.x},${b.y},${b.width},${b.height},${this.faded ? '' : this.regionsKey},${this.isKey},${this.pressedInRegion},${passAll},${this.clipPath}`;
    if (keyNow === this.lastPollKey && this.thawFrom === null) return;
    this.lastPollKey = keyNow;
    const x = m.x - b.x, y = m.y - b.y;
    const inside = this.hits(x, y, holes);
    const interactive = !passAll && (inside || this.pressedInRegion);
    const slop = this.ignoring === 'forward' ? FORWARD_FAR : FORWARD_NEAR;
    const forward = !traits(this.o.platform).forwardHooksMouse || (!passAll && regions.some((r) => within(r, x, y, slop)));
    const ignoring = !interactive && (forward ? 'forward' : true);
    if (this.ignoring !== ignoring) {
      this.ignoring = ignoring;
      win.setIgnoreMouseEvents(!interactive, { forward: ignoring === 'forward' });
    }
    const inPanel = x >= 0 && y >= 0 && x < b.width && y < b.height;
    if (inPanel || !this.pointerOutside) this.pointer.send({ x, y, inside });
    this.pointerOutside = !inPanel;
    const hold = this.isKey || (!this.o.inert && regions.some((r) => within(r, x, y, FREEZE_SLOP))) || (this.frozen && this.pressedInRegion);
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

  private holes(b: Rectangle): Rectangle[] {
    return (this.o.covers?.() ?? []).flatMap((c) => {
      const d = this.o.toDip(c);
      const x = Math.max(d.x - b.x, 0), y = Math.max(d.y - b.y, 0);
      const width = Math.min(d.x + d.width - b.x, b.width) - x, height = Math.min(d.y + d.height - b.y, b.height) - y;
      return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
    });
  }

  private clip(contents: WebContents, holes: Rectangle[]): void {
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
    this.setBlur(this.blur);
    const old = this.clipCss;
    this.clipCss = path ? contents.insertCSS(`html { clip-path: path(evenodd, 'M0 0H99999V99999H0Z${path}') !important; }`).catch((e: unknown) => {
      this.desk(`clip-path insert failed: ${errorText(e)}`);
      return '';
    }) : null;
    if (old) void old.then((key) => contents.removeInsertedCSS(key))
      .catch((e: unknown) => this.desk(`clip-path remove failed: ${errorText(e)}`));
  }

  private dragBegan(pointer: Point): void {
    this.endGlide();
    this.drag = this.frame && { pointer, from: this.frame };
  }

  /** Electron emits `before-mouse-event` for each before `sendInputEvent` returns. */
  private click(contents: WebContents, at: Point): void {
    this.replaying = true;
    try {
      for (const type of ['mouseDown', 'mouseUp'] as const) contents.sendInputEvent({ type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
    } finally {
      this.replaying = false;
    }
  }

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

  private updateShown(): void {
    const wanted = this.win !== null && this.regions.length > 0;
    this.isHeld = wanted && !this.isShown && !this.keyOnShow && this.o.appHidden();
    if (this.isHeld) return;
    if (wanted) {
      if (this.idleTimer !== null) clearTimeout(this.idleTimer);
      this.idleTimer = null;
      if (this.hideTimer) clearTimeout(this.hideTimer);
      this.hideTimer = null;
      if (this.isShown) return;
      this.awaitingFrame = true;
      this.isShown = true;
      this.desk(`regions ready (${this.regions.length})`);
      this.visibility.send(true);
      this.onVisibility();
    } else if (this.isShown && !this.hideTimer) {
      this.hideTimer = setTimeout(() => this.hide('no content'), HIDE_DELAY_MS);
    }
  }

  private hide(reason: string): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.isHeld = false;
    if (!this.isShown) return;
    this.desk(`hidden (${reason})`);
    this.endGlide();
    this.win?.hide();
    if (this.isCommand && this.win) this.win.setBounds({ ...this.win.getBounds(), width: CLOSED_SIZE, height: CLOSED_SIZE }, false);
    this.awaitingFrame = false;
    this.isShown = false;
    this.win?.setIgnoreMouseEvents(true);
    this.ignoring = null;
    this.lastPollKey = null;
    this.letGo();
    this.visibility.send(false);
    this.reapWhenIdle();
    this.onVisibility();
  }

  private desk(line: string): void {
    this.o.log(`desk: ${this.o.kind} ${line}`);
  }
}
