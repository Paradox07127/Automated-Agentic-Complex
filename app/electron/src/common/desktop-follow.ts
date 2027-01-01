import { type DockReason, type PanelSide, type UnreadItem, WHEEL_BOX } from '../../../../protocol/ui-bridge/desktop.mts';
import { boxContains } from './c3.ts';
import { type AnchorInput, AnchorTracker } from './desktop-anchor.ts';
import type { SelectionCommand } from './desktop-hotkey.ts';
import type { WindowCommand } from './handover.ts';
import { gap } from './keepclear.ts';
import {
  anchorPayload, type AnchorPayload, type Bust, byFace, cardIn, type CardInsets, EDGE, facingInset, fallbackInsets, type FollowState, GAP,
  headTop, inset, keepOutOf, type LayoutInput, layoutScreen, overlaps, place, type PanelKind, type PanelPlacement, type PanelRequest, type SideMemory,
  type UserOffset, userOffset, wheelFrame,
} from './desktop-layout.ts';
import { maxX, maxY, midX, midY, type Point, type Rect, sameRect, type ScreenInfo } from './placement.ts';
import { sameList } from './surfaces.ts';

/** `fade` goes out where it is and comes in at its new place. */
export type MoveBy = 'set' | 'glide' | 'fade';

export interface FollowPanel {
  readonly isShown: boolean;
  readonly isFrozen: boolean;
  readonly isKey: boolean;
  readonly isDragging: boolean;
  readonly contentSize: { w: number; h: number } | null;
  readonly cardInsets: CardInsets | null;
  /** What the user can click in it, as insets. */
  readonly clicks: readonly CardInsets[];
  /** Where it is now, on its way too. */
  readonly frame: Rect | null;
  move(frame: Rect, by: MoveBy): void;
  pushAnchor(anchor: AnchorPayload): void;
  takeKey(): void;
  releaseKey(): void;
}

export interface OffsetStore {
  get(kind: PanelKind): UserOffset | null;
  set(kind: PanelKind, offset: UserOffset): void;
  clear(kind: PanelKind): void;
}

/** `at`, `x` and `y` are CSS px from the page's top-left; `ms` counts from the press. */
export type InputOpen = { kind: 'open'; mode: 'input'; inputId: string };
export type DesktopCommand = { kind: 'open'; mode: 'ring'; id: number; at?: Point } | InputOpen | { kind: 'closeInput'; inputId: string }
  | { kind: 'leaveInput'; inputId: string; from: 'outside' | 'hotkey' }
  | { kind: 'close' } | { kind: 'openConsole'; id: number }
  | { kind: 'scope'; scopeId: string; files: number } | SelectionCommand | { kind: 'expandStack' } | { kind: 'notice'; text: string }
  | { kind: 'reopen'; item: UnreadItem }
  | { kind: 'ringPointer'; phase: 'move'; x: number; y: number } | { kind: 'ringPointer'; phase: 'up'; x: number; y: number; ms: number }
  | WindowCommand;

const GLIDE = 0.35;
/** Time constant in seconds. */
const HEAD_EASE = 0.1;
const TOLERANCE = 0.5;
const SIZE_STEP = 2;
const RESIZE_INTERVAL = 0.1;
const FACE_HOLD = 0.3;
const FACE_SLACK = 4;
const ANCHOR_SETTLE = 0.15;
const CONSOLE_SIZE_WAIT = 0.3;
/** Points, as are `PIN_DISTANCE` and `MAX_USER_GAP`. */
const SNAP_DISTANCE = 12;
const PIN_DISTANCE = 400;
const MAX_USER_GAP = 240;
/** Points: a longer way, or one to another screen, is not flown across. */
const FADE_DISTANCE = 240;
const KINDS: PanelKind[] = ['bubble', 'chip', 'dock', 'mood', 'cmd', 'console'];

const near = (a: Rect, b: Rect) => Math.abs(a.x - b.x) < TOLERANCE && Math.abs(a.y - b.y) < TOLERANCE && Math.abs(a.w - b.w) < TOLERANCE
  && Math.abs(a.h - b.h) < TOLERANCE;
const sameAnchor = (a: AnchorPayload | undefined, b: AnchorPayload) => !!a && JSON.stringify(a) === JSON.stringify(b);
const samePoint = (a: Point | null | undefined, b: Point | null | undefined) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y);
const sameScreens = (a: readonly ScreenInfo[], b: readonly ScreenInfo[]) =>
  sameList(a, b, (x, y) => x.id === y.id && sameRect(x.frame, y.frame) && sameRect(x.visibleFrame, y.visibleFrame));
const sameInsets = (a: CardInsets, b: CardInsets) => a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom;
const scaled = (i: CardInsets, r: number): CardInsets => ({ left: i.left * r, right: i.right * r, top: i.top * r, bottom: i.bottom * r });
const sameRequest = (a: PanelRequest, b: PanelRequest) => a.kind === b.kind && a.size.w === b.size.w && a.size.h === b.size.h
  && sameInsets(a.cardInsets, b.cardInsets) && sameList(a.clicks, b.clicks, sameInsets) && sameRect(a.stays, b.stays) && a.side === b.side
  && sameRect(a.statusItem ?? null, b.statusItem ?? null)
  && (a.userOffset === b.userOffset || (!!a.userOffset && !!b.userOffset && a.userOffset.side === b.userOffset.side
    && a.userOffset.gap === b.userOffset.gap && a.userOffset.along === b.userOffset.along))
  && samePoint(a.pin, b.pin) && a.pixelsPerCss === b.pixelsPerCss;
const sameLayout = (a: LayoutInput, b: LayoutInput) => sameRect(a.body, b.body) && sameRect(a.head, b.head)
  && sameRect(a.face, b.face) && a.screen === b.screen && a.lastScreen === b.lastScreen && a.docked === b.docked
  && a.scale === b.scale && a.bust === b.bust && a.holdSides === b.holdSides && a.pixelsPerDip === b.pixelsPerDip
  && samePoint(a.mouse, b.mouse) && sameList(a.reserved, b.reserved, sameRect) && sameScreens(a.screens, b.screens)
  && sameList(a.requests, b.requests, sameRequest);
/** With no hidden column, `place` gives the same layout at any later time. */
const resting = (a: SideMemory | null, b: SideMemory | null) => b === null ? a === null
  : b.hiddenAt === null && a !== null && a.side === b.side && a.hiddenAt === null;

function shift(a: Rect, b: Rect): number {
  return Math.max(Math.abs(a.x - b.x), Math.abs(maxX(a) - maxX(b)), Math.abs(a.y - b.y), Math.abs(maxY(a) - maxY(b)));
}

function followRadius(height: number, unit: number): number { return Math.max(48 * unit, 0.12 * height); }

function headRadius(height: number, unit: number): number { return Math.max(16 * unit, 0.04 * height); }

function depth(a: Rect, b: Rect): number {
  return Math.max(0, Math.min(Math.min(maxX(a), maxX(b)) - Math.max(a.x, b.x), Math.min(maxY(a), maxY(b)) - Math.max(a.y, b.y)));
}

export class DesktopFollow {
  /** The open the wheel went out with, while it is open. */
  openCommand: Extract<DesktopCommand, { mode: 'ring' }> | null = null;
  input: InputOpen | null = null;
  private nextOpen = 0;
  consoleId: number | null = null;
  get consoleOpen(): boolean { return this.consoleId !== null; }
  private cmdShown = false;
  private consoleShown = false;
  private consolePlaced = false;
  private consoleOldSize: { w: number; h: number } | null = null;
  private consoleWaitFrom: number | null = null;
  private statusItem: Rect | null = null;
  private readonly consoleCommand: (c: DesktopCommand) => void;
  private readonly command: (c: DesktopCommand) => void;
  private readonly panels: Partial<Record<PanelKind, FollowPanel>>;
  private readonly log: (line: string) => void;
  private readonly tracker = new AnchorTracker();
  private memory: SideMemory | null = null;
  private glideUntil: number | null = null;
  private followed: Rect | null = null;
  /** From the middle of `followed` to her face. */
  private headDX = 0;
  private face: Rect | null = null;
  private faceTarget: Rect | null = null;
  private faceAt = 0;
  private scale = 1;
  private unit = 1;
  bust: Bust | null = null;
  private reserved: Rect[] = [];

  reserve(areas: Rect[]) {
    if (sameList(areas, this.reserved, sameRect)) return;
    this.reserved = areas;
    for (const kind of KINDS.filter(byFace)) {
      if (this.applied[kind] && !this.pins[kind] && !this.held(kind)) this.placeNow.add(kind);
    }
  }
  private faceSince: number | null = null;
  private anchorBox: Rect | null = null;
  private anchorSince = 0;
  private applied: Partial<Record<PanelKind, Rect>> = {};
  private placedSize: Partial<Record<PanelKind, { w: number; h: number }>> = {};
  private ratios: Partial<Record<PanelKind, number>> = {};
  private readonly pixelsPerDip: (screen: ScreenInfo) => number;
  private sides: Partial<Record<PanelKind, PanelSide>> = {};
  private movedAt: Partial<Record<PanelKind, number>> = {};
  private anchors: Partial<Record<PanelKind, AnchorPayload>> = {};
  private loggedPhase: string | null = null;
  private readonly offsets: OffsetStore;
  private pins: Partial<Record<PanelKind, { topLeft: Point; card: Rect; screen: number | null }>> = {};
  private wheel: Rect | null = null;
  private placeNow = new Set<PanelKind>();
  private lastInput: LayoutInput | null = null;
  private laidOut: { input: LayoutInput; placements: Partial<Record<PanelKind, PanelPlacement>>; memory: SideMemory | null; resting: boolean } | null = null;
  private made: Partial<Record<PanelKind, { from: unknown[]; screens: ScreenInfo[]; anchor: AnchorPayload }>> = {};
  private live: Rect | null = null;
  private unheard = true;
  private screens: ScreenInfo[] = [];
  private going = false;
  /** The size her hover buttons had last, in CSS px: their page goes while they are closed. */
  private dockSize: { w: number; h: number } | null = null;
  /** The chip page draws nothing without room, so its panel hides; it stays in the layout, which tells it of room again. */
  private chipWaits = false;
  /** Her gesture for the bubble; `side` is null until she got it. */
  private presented: { token: string; side: 'left' | 'right' | null } | null = null;
  /** False when it did not reach her. */
  onPresent: (token: string, side: 'left' | 'right', open: boolean) => boolean = () => false;

  constructor(panels: Partial<Record<PanelKind, FollowPanel>>, log: (line: string) => void,
    command: (c: DesktopCommand) => void, consoleCommand: (c: DesktopCommand) => void,
    offsets: OffsetStore, pixelsPerDip: (screen: ScreenInfo) => number) {
    this.panels = panels;
    this.log = log;
    this.command = command;
    this.consoleCommand = consoleCommand;
    this.offsets = offsets;
    this.pixelsPerDip = pixelsPerDip;
  }

  get wantsTicks(): boolean {
    return this.closesOnOutsideClick || this.chipWaits || KINDS.some((k) => this.panels[k]?.isShown);
  }

  /** The panels go with her as she walks, is dragged or her camera turns: each of her frames needs a tick. */
  get atFrameRate(): boolean { return this.going && this.wantsTicks; }

  get wheelOpen(): boolean { return this.openCommand !== null; }

  /** Until she is first heard there is no place beside her: only what the user opened shows. */
  get bubbleWaits(): boolean { return this.unheard && this.input === null; }

  get closesOnOutsideClick(): boolean { return this.consoleOpen || this.wheelOpen || this.input !== null; }

  /** Kept on `centre`'s screen; with `at` the page gets `centre` as the wheel's centre. */
  openWheel(centre: Point, screens: ScreenInfo[], at: boolean): void {
    this.log('desk: open ring');
    this.cmdShown = false;
    delete this.applied.cmd;
    const screen = screens.find((x) => boxContains(x.frame, centre)) ?? screens[0];
    const ratio = screen ? this.pixelsPerDip(screen) : 1;
    const f = this.wheel = wheelFrame(centre, WHEEL_BOX * ratio, screens, ratio);
    this.openCommand = { kind: 'open', mode: 'ring', id: ++this.nextOpen,
      ...(at && { at: { x: Math.round((centre.x - f.x) / ratio), y: Math.round((maxY(f) - centre.y) / ratio) } }) };
    this.command(this.openCommand);
    this.panels.cmd?.takeKey();
  }

  close(reason: 'outside' | 'blur' | 'quick input' | 'command' = 'command'): void {
    if (!this.wheelOpen) return;
    this.log(`desk: close ring (${reason})`);
    this.openCommand = this.wheel = null;
    this.command({ kind: 'close' });
    this.panels.cmd?.releaseKey();
  }

  openConsole(statusItem: Rect | null): void {
    const console = this.panels.console, size = console?.contentSize;
    this.consoleId = ++this.nextOpen;
    this.log(`desk: open console #${this.consoleId}`);
    this.statusItem = statusItem;
    this.consoleShown = false;
    delete this.applied.console;
    this.consoleOldSize = this.consolePlaced ? null : size ?? null;
    this.consoleWaitFrom = null;
    this.consoleCommand({ kind: 'openConsole', id: this.consoleId });
    console?.takeKey();
  }

  closeConsole(reason = 'command'): void {
    if (!this.consoleOpen) return;
    this.log(`desk: close console #${this.consoleId} (${reason})`);
    this.consoleId = null;
    this.consoleShown = false;
    this.consoleCommand({ kind: 'close' });
    this.panels.console?.releaseKey();
  }

  /** A bare `close` goes out without a wheel too, so a page that kept its last open starts afresh; `first` goes out just before
   *  the open. */
  openQuickInput(input: InputOpen, first?: DesktopCommand, local = false): void {
    this.log('desk: open quick input');
    if (this.wheelOpen) this.close('quick input');
    else this.command({ kind: 'close' });
    this.closeConsole('quick input');
    if (first) this.command(first);
    this.input = input;
    // A reply unfolded by the bubble already has its text and focus. Do not mount it twice.
    if (!local) this.command(input);
    this.panels.bubble?.takeKey();
  }

  closeQuickInput(): void {
    if (!this.input) return;
    const { inputId } = this.input;
    this.input = null;
    this.command({ kind: 'closeInput', inputId });
    this.panels.bubble?.releaseKey();
  }

  /** The page closes it, as Esc does; for a click elsewhere only while nothing is written, attached or said in it. */
  leaveQuickInput(from: 'outside' | 'hotkey'): void {
    if (this.input) this.command({ kind: 'leaveInput', inputId: this.input.inputId, from });
  }

  tick(input: AnchorInput, mouse: Point): void {
    if (input.placement) this.scale = input.placement.w / 540;
    const { screens, now } = input;
    this.screens = screens;
    // The shares of `bust` are of what shows of her: her capsules go on below the screen.
    const snapshot = this.tracker.update(this.bust ? { ...input, stand: input.visual } : input);
    const cmd = this.panels.cmd;
    if (cmd && this.wheelOpen) {
      if (cmd.isShown) this.cmdShown = true;
      else if (this.cmdShown) {
        this.log('desk: ring closed by the page');
        this.openCommand = this.wheel = null;
      }
    }
    const console = this.panels.console;
    if (console && this.consoleOpen) {
      if (console.isShown) this.consoleShown = true;
      else if (this.consoleShown) {
        this.log('desk: console closed by the page');
        this.consoleId = null;
        this.consoleShown = false;
      }
    }
    const docked: DockReason | null = snapshot.docked;
    const phase = docked ? `docked(${docked})` : 'following';
    if (phase !== this.loggedPhase) {
      this.loggedPhase = phase;
      this.log(`desk: anchor ${phase}`);
    }
    const { frozen } = this;
    const old = this.consoleOldSize;
    if (this.consoleOpen && old && console?.isShown) {
      const from = this.consoleWaitFrom ?? now, size = console.contentSize;
      this.consoleWaitFrom = from;
      if (!size || size.w !== old.w || size.h !== old.h || now - from >= CONSOLE_SIZE_WAIT) {
        this.consoleOldSize = null;
        this.consoleWaitFrom = null;
      }
    }
    const consoleWaits = this.consoleOpen && this.consoleOldSize !== null;
    this.unheard = !docked && !snapshot.box;
    const unplaced = (k: PanelKind) => k === 'bubble' ? this.bubbleWaits : this.unheard && k !== 'console' && k !== 'cmd';
    const shown = KINDS.filter((k) => this.panels[k]?.isShown && this.panels[k]!.contentSize !== null && !(k === 'console' && consoleWaits) && !unplaced(k));
    for (const kind of KINDS) {
      if (shown.includes(kind)) continue;
      delete this.applied[kind];
      delete this.placedSize[kind];
      delete this.sides[kind];
    }
    const { chip } = this.panels;
    this.chipWaits = !docked && !!this.anchors.chip?.docked && !!chip?.contentSize && !chip.isShown;
    const laid: PanelKind[] = this.chipWaits ? [...shown, 'chip'] : shown;
    const lastHead = this.followed && this.head(this.followed);
    const home = layoutScreen({ head: lastHead, screen: snapshot.screen?.id ?? null, lastScreen: snapshot.lastScreen?.id ?? null, screens, mouse });
    this.unit = home ? this.pixelsPerDip(home) : 1;
    for (const kind of KINDS) {
      const pin = this.pins[kind], f = this.applied[kind] ?? pin?.card, ratio = this.ratios[kind];
      const on = (f && screens.find((s) => boxContains(s.frame, { x: midX(f), y: midY(f) }))) || home;
      this.ratios[kind] = on ? this.pixelsPerDip(on) : 1;
      if (!pin || !snapshot.screen) continue;
      if (pin.screen !== null && pin.screen !== snapshot.screen.id) delete this.pins[kind];
      if (screens === this.lastInput?.screens && ratio === this.ratios[kind] && this.applied[kind]) continue;
      if (laid.includes(kind) && !docked) {
        const { w, h } = this.size(kind);
        pin.card = cardIn(this.insets(kind), { x: pin.topLeft.x, y: pin.topLeft.y - h, w, h });
      }
      if (screens.some((s) => overlaps(s.visibleFrame, pin.card))) continue;
      delete this.pins[kind];
      delete this.applied[kind];
      this.ratios[kind] = this.unit;
    }

    let next: FollowState;
    if (docked) next = 'docked';
    else if (snapshot.dragging) next = 'dragging';
    else if (input.moving) next = 'moving';
    else next = this.glideUntil !== null && now < this.glideUntil ? 'glide' : 'settled';
    if (frozen) next = 'frozen';
    let follow = next !== 'frozen' && next !== 'moving' && !snapshot.stalled;
    const { box } = snapshot;
    if (!docked && box) this.live = box;
    const face = box && keepOutOf('bubble', box, this.face ? headTop(this.face) : this.head(box), this.scale, this.bust, this.face, this.unit);
    const bubble = this.attachedBubble(shown), onFace = !!face && !!bubble && depth(bubble.card, face) > FACE_SLACK * this.unit;
    this.faceSince = onFace ? this.faceSince ?? now : null;
    if (!box || !this.anchorBox || shift(box, this.anchorBox) > headRadius(box.h, this.unit)) {
      this.anchorBox = box;
      this.anchorSince = now;
    }
    // The settled panels wait for her box to hold, so they never go to one it passed.
    if (input.placement && now - this.anchorSince < ANCHOR_SETTLE && (next === 'settled' || next === 'glide')) follow = false;
    // On another screen the panels go there at once, on her way too; so they do after a leap, unless the user holds one. Her sway over the seam is neither.
    const on = (head: Rect | null) => layoutScreen({ head, screen: snapshot.screen?.id ?? null, lastScreen: snapshot.lastScreen?.id ?? null, screens, mouse })?.id;
    const crosses = !frozen && !!box && !!this.followed && shift(box, this.followed) > headRadius(box.h, this.unit) && on(this.head(box)) !== on(lastHead);
    const leaps = !frozen && !!this.faceTarget && !!snapshot.face && shift(this.faceTarget, snapshot.face) > FADE_DISTANCE * this.unit;
    if (!box || !this.followed || docked || next === 'dragging' || crosses || (follow && this.leavesDeadZone(box, shown, screens, now))) {
      this.followed = box;
      this.headDX = box && snapshot.face ? midX(snapshot.face) - midX(box) : 0;
    }
    const faceWas = this.face, liveHead = snapshot.face;
    if (!liveHead || !this.followed) this.face = this.faceTarget = null;
    else if (!this.face || !this.faceTarget || docked || next === 'dragging' || crosses || leaps) this.face = this.faceTarget = liveHead;
    else if (!frozen && !snapshot.stalled) {
      const t = this.faceTarget;
      if (Math.hypot(midX(liveHead) - midX(t), midY(liveHead) - midY(t)) > headRadius(this.followed.h, this.unit)) this.faceTarget = liveHead;
      const to = this.faceTarget, f = this.face, a = 1 - Math.exp(-Math.max(0, now - this.faceAt) / HEAD_EASE);
      this.face = shift(f, to) < TOLERANCE ? to
        : { x: f.x + (to.x - f.x) * a, y: f.y + (to.y - f.y) * a, w: f.w + (to.w - f.w) * a, h: f.h + (to.h - f.h) * a };
    }
    this.faceAt = now;
    const eases = !sameRect(faceWas, this.face);
    this.going = next === 'dragging' || next === 'moving' || eases;
    const resized = new Set(shown.filter((k) => {
      const a = this.placedSize[k], s = this.size(k);
      return !!a && (a.w !== s.w || a.h !== s.h);
    }));

    let placements: Partial<Record<PanelKind, PanelPlacement>> = {};
    const layout: LayoutInput = {
      reserved: this.reserved, body: this.followed, head: this.followed && this.head(this.followed), screen: snapshot.screen?.id ?? null,
      lastScreen: snapshot.lastScreen?.id ?? null, screens, docked, mouse, now, scale: this.scale, bust: this.bust, memory: this.memory,
      face: this.face, holdSides: this.face !== null && input.moving, pixelsPerDip: this.pixelsPerDip,
      requests: laid.map((kind) => this.request(kind)),
    };
    this.lastInput = layout;
    const dockEnded = this.chipWaits && this.anchors.chip!.docked !== 'noroom';
    const pending = resized.size > 0 || this.placeNow.size > 0 || dockEnded || shown.some((k) => !this.applied[k]);
    // What the user holds stays where it is, and the column goes out of its way.
    const yields = frozen && shown.includes('chip') && !this.held('chip') && !snapshot.stalled;
    if (follow || eases || pending || yields) {
      const last = this.laidOut;
      if (!pending && last !== null && last.memory === this.memory && last.resting && sameLayout(last.input, layout)) placements = last.placements;
      else {
        const result = place(layout);
        placements = result.placements;
        this.laidOut = { input: layout, placements, memory: result.memory, resting: resting(this.memory, result.memory) };
        this.memory = result.memory;
      }
      if (!follow && !eases && !pending) placements = { chip: placements.chip };
    }

    if (this.presented?.side && !this.panels.bubble?.isShown) this.dismissPresent();
    const carried = this.placeNow;
    this.placeNow = new Set();
    let glided = false;
    for (const kind of shown) {
      const panel = this.panels[kind], placement = placements[kind];
      if (!panel || !placement || panel.isDragging) continue;
      // Without room its page puts the face away; until then it stays where it was, or out of sight.
      if (kind === 'mood' && placement.docked !== null) continue;
      const target = placement.frame, current = this.applied[kind];
      if (current) {
        if (resized.has(kind)) {
          if (now - (this.movedAt[kind] ?? -Infinity) < RESIZE_INTERVAL) continue;
          panel.move(target, this.far(current, target, screens) ? 'fade' : 'glide');
        } else {
          const along = eases && byFace(kind);
          if ((!follow && !along && !carried.has(kind) && !(yields && kind === 'chip')) || near(current, target)) continue;
          if (this.far(current, target, screens)) panel.move(target, 'fade');
          else if (next === 'dragging' || (along && placement.side === this.sides[kind])) panel.move(target, 'set');
          else {
            panel.move(target, 'glide');
            glided = true;
          }
        }
      } else {
        panel.move(target, 'set');
      }
      this.applied[kind] = target;
      this.placedSize[kind] = this.size(kind);
      this.sides[kind] = placement.side;
      this.movedAt[kind] = now;
      if (kind === 'console') this.consolePlaced = true;
      if (kind === 'bubble' && this.presented?.side === null) {
        const side = this.sideOf('bubble')!;
        this.log(`desk: present open ${side}`);
        this.presented = this.onPresent(this.presented.token, side, true) ? { ...this.presented, side } : null;
      }
    }
    if (glided) {
      this.glideUntil = now + GLIDE;
      if (next === 'settled') next = 'glide';
    }

    for (const kind of laid) {
      const panel = this.panels[kind]!;
      const last = this.anchors[kind], placement = placements[kind];
      const waits = !shown.includes(kind);
      if (waits && (!placement || placement.docked === last!.docked)) continue;
      let anchor: AnchorPayload, checked = false;
      if (next === 'dragging' && last && !waits) anchor = { ...last, state: 'dragging' };
      else if (placement) {
        const head = this.face && byFace(kind) ? headTop(this.face) : box && this.head(box);
        // `placements` stays the same object while the layout is not run again.
        const from = [placement, next, head?.x, head?.y, head?.w, head?.h, this.ratios[kind], this.unit], made = this.made[kind];
        if (last !== undefined && made?.anchor === last && sameList(made.from, from) && sameScreens(made.screens, screens)) continue;
        anchor = anchorPayload(kind, placement, next, head, screens, this.pixelsPerDip);
        checked = true;
        const same = sameAnchor(last, anchor);
        this.made[kind] = { from, screens, anchor: same ? last! : anchor };
        if (same) continue;
      }
      else if (last) anchor = { ...last, state: next };
      else continue;
      if (!checked && sameAnchor(last, anchor)) continue;
      this.anchors[kind] = anchor;
      panel.pushAnchor(anchor);
    }
    // The bubble page draws nothing while she is docked, so its panel hides; only this tells it the dock ended.
    for (const kind of KINDS) {
      const panel = this.panels[kind], last = this.anchors[kind];
      if (laid.includes(kind) || !panel || !last || last.docked === docked) continue;
      const anchor = { ...last, docked, state: next };
      this.anchors[kind] = anchor;
      panel.pushAnchor(anchor);
    }
  }

  userMoved(kind: PanelKind, frame: Rect): void {
    const live = this.live;
    if (!live) return;
    delete this.pins[kind];
    const slot = this.defaultSlot(kind, live), u = this.unit;
    if (slot && Math.hypot(frame.x - slot.x, maxY(frame) - maxY(slot)) <= SNAP_DISTANCE * u) {
      this.offsets.clear(kind);
    } else if (gap(frame, live) > PIN_DISTANCE * u) {
      this.offsets.clear(kind);
      this.pins[kind] = { topLeft: { x: frame.x, y: maxY(frame) }, card: cardIn(this.insets(kind), frame), screen: this.lastInput?.screen ?? null };
    } else {
      const face = byFace(kind) ? this.face : null;
      const head = face ? headTop(face) : this.head(live);
      const o = userOffset(frame, keepOutOf(kind, live, head, this.scale, this.bust, face, u), head);
      o.gap = Math.min(o.gap, MAX_USER_GAP * u);
      this.offsets.set(kind, o);
      this.sides[kind] = o.side;
    }
    this.followed = live;
    this.applied[kind] = frame;
    this.placeNow.add(kind);
  }

  resetOffset(kind: PanelKind): void {
    this.offsets.clear(kind);
    delete this.pins[kind];
    this.placeNow.add(kind);
  }

  resetOffsets(): void {
    for (const kind of KINDS) this.offsets.clear(kind);
    this.pins = {};
    this.placeNow = new Set(KINDS);
  }

  present(token: string): void {
    if (this.applied.bubble) return;
    this.presented ??= { token, side: null };
  }

  dismissPresent(): void {
    const p = this.presented;
    this.presented = null;
    if (!p?.side) return;
    this.log(`desk: present close ${p.side}`);
    this.onPresent(p.token, p.side, false);
  }

  /** Whether her hover buttons have a place, one they can go to now, off what the user can click in the bubble. */
  dockHasRoom(): boolean {
    const input = this.lastInput, { dock, bubble } = this.panels;
    if (dock?.contentSize) this.dockSize = dock.contentSize;
    if (!input || !this.dockSize || !bubble?.isShown) return true;
    const ratio = this.ratios.dock ?? 1;
    const requests = [...input.requests.filter((r) => r.kind !== 'dock'), { ...this.request('dock'), size: { w: this.dockSize.w * ratio, h: this.dockSize.h * ratio } }];
    const to = place({ ...input, requests }).placements.dock, side = this.sides.dock;
    return !!to && !(this.frozen && side && side !== to.side);
  }

  placedCard(kind: PanelKind): { card: Rect; side: PanelSide } | null {
    const f = this.applied[kind], side = this.sides[kind];
    return f && side ? { card: cardIn(this.insets(kind), f), side } : null;
  }

  sideOf(kind: PanelKind): 'left' | 'right' | null {
    const f = this.applied[kind], side = this.sides[kind];
    if (!f || !side) return null;
    return side === 'left' || side === 'right' ? side : this.followed && midX(f) < midX(this.followed) ? 'left' : 'right';
  }

  private defaultSlot(kind: PanelKind, body: Rect): Rect | null {
    const input = this.lastInput;
    if (!input || !input.requests.some((r) => r.kind === kind)) return null;
    const p = place({ ...input, body, head: this.head(body),
      requests: input.requests.map((r) => (r.kind === kind ? { ...r, userOffset: null, pin: null } : r)) }).placements[kind];
    return p && p.docked === null ? p.frame : null;
  }

  private head(box: Rect): Rect { return { x: midX(box) + this.headDX, y: maxY(box), w: 0, h: 0 }; }

  private far(a: Rect, b: Rect, screens: ScreenInfo[]): boolean {
    const on = (r: Rect) => screens.find((s) => boxContains(s.frame, { x: midX(r), y: midY(r) }))?.id;
    return Math.hypot(midX(a) - midX(b), midY(a) - midY(b)) > FADE_DISTANCE * this.unit || on(a) !== on(b);
  }

  private get frozen(): boolean {
    return KINDS.some((k) => this.panels[k]?.isShown && this.held(k));
  }

  /** In use where it stands, which is nowhere once its display is gone. */
  private held(kind: PanelKind): boolean {
    const panel = this.panels[kind], at = panel?.frame;
    return !!panel && (panel.isFrozen || panel.isKey) && (!at || this.screens.some((s) => overlaps(s.frame, at)));
  }

  private request(kind: PanelKind): PanelRequest {
    const panel = this.panels[kind], size = this.size(kind), ratio = this.ratios[kind] ?? 1, at = panel?.frame;
    const held = this.held(kind);
    const stays = held && at && Math.abs(at.w - size.w) < SIZE_STEP * ratio && Math.abs(at.h - size.h) < SIZE_STEP * ratio ? at : null;
    return { kind, size, cardInsets: this.insets(kind), clicks: (panel?.clicks ?? []).map((i) => scaled(i, ratio)), stays,
      side: (held && this.sides[kind]) || null, pixelsPerCss: ratio,
      userOffset: this.offsets.get(kind), pin: kind === 'cmd' && this.wheel ? { x: this.wheel.x, y: maxY(this.wheel) } : this.pins[kind]?.topLeft ?? null,
      ...(kind === 'console' ? { statusItem: this.statusItem } : {}) };
  }

  private insets(kind: PanelKind): CardInsets {
    return scaled(this.panels[kind]?.cardInsets ?? fallbackInsets(kind), this.ratios[kind] ?? 1);
  }

  private size(kind: PanelKind): { w: number; h: number } {
    const page = this.panels[kind]?.contentSize ?? { w: 0, h: 0 }, r = this.ratios[kind] ?? 1;
    const size = { w: page.w * r, h: page.h * r };
    const a = this.placedSize[kind];
    return a && Math.abs(a.w - size.w) < SIZE_STEP * r && Math.abs(a.h - size.h) < SIZE_STEP * r ? a : size;
  }

  private attachedBubble(shown: PanelKind[]): { frame: Rect; card: Rect; side: PanelSide } | null {
    const frame = this.applied.bubble, side = this.sides.bubble;
    if (!shown.includes('bubble') || this.pins.bubble || !frame || !side || !['left', 'right', 'above', 'below'].includes(side)) return null;
    return { frame, card: cardIn(this.insets('bubble'), frame), side };
  }

  private leavesDeadZone(box: Rect, shown: PanelKind[], screens: ScreenInfo[], now: number): boolean {
    if (!this.followed || shown.length === 0) return true;
    if (shift(box, this.followed) > followRadius(box.h, this.unit)) return true;
    const head = this.head(box);
    if (this.faceSince !== null && now - this.faceSince >= FACE_HOLD) return true;
    // On the seam of two screens her sway changes the one under her head, not the one her panels are on.
    const screen = screens.find((s) => boxContains(s.frame, this.head(this.followed!)));
    const p = this.attachedBubble(shown);
    if (!screen || !p) return false;
    const u = this.unit, v = inset(screen.visibleFrame, EDGE * u);
    const k = keepOutOf('bubble', box, head, this.scale, this.bust, null, u);
    const reachIn = GAP * u - facingInset(this.insets('bubble'), p.side);
    const w = reachIn + p.frame.w + GAP * u, h = reachIn + p.frame.h;
    return p.side === 'right' && maxX(v) - maxX(k) < w
      || p.side === 'left' && k.x - v.x < w
      || p.side === 'above' && maxY(v) - maxY(k) < h
      || p.side === 'below' && k.y - v.y < h;
  }
}
