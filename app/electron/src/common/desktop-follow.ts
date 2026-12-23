import { WHEEL_BOX } from '../../../../protocol/ui-bridge/desktop.mts';
import { type AnchorInput, AnchorTracker, shift } from './desktop-anchor.ts';
import type { SelectionCommand } from './desktop-hotkey.ts';
import type { WindowCommand } from './handover.ts';
import {
  anchorPayload, type AnchorPayload, type Bust, cardIn, type CardInsets, type DockReason, EDGE, facingInset, fallbackInsets, type FollowState, GAP,
  headTop, inset, keepOutOf, type LayoutInput, layoutScreen, overlaps, place, type PanelKind, type PanelPlacement, type PanelRequest, type PanelSide,
  type SideMemory, type UserOffset, userOffset, wheelFrame,
} from './desktop-layout.ts';
import { contains, maxX, maxY, midX, midY, offset, type Point, type Rect, sameRect, type ScreenInfo } from './placement.ts';
import type { UnreadItem } from './menus.ts';
import { sameList } from './surfaces.ts';

export interface FollowPanel {
  readonly isShown: boolean;
  readonly isFrozen: boolean;
  readonly isKey: boolean;
  readonly isDragging: boolean;
  readonly contentSize: { w: number; h: number } | null;
  readonly cardInsets: CardInsets | null;
  move(frame: Rect, animated: boolean): void;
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
export type DesktopCommand = { kind: 'open'; mode: 'ring' | 'input'; at?: Point } | { kind: 'close' } | { kind: 'openConsole' }
  | { kind: 'scope'; scopeId: string; files: number } | SelectionCommand | { kind: 'expandStack' } | { kind: 'notice'; text: string }
  | { kind: 'reopen'; item: UnreadItem }
  | { kind: 'ringPointer'; phase: 'move'; x: number; y: number } | { kind: 'ringPointer'; phase: 'up'; x: number; y: number; ms: number }
  | WindowCommand;

/** Seconds she has to make her gesture before the panel shows, or goes, anyway. */
const PRESENT_OPEN_WAIT = 3.5;
const PRESENT_CLOSE_WAIT = 1.5;

/** Her gesture for the bubble; `opened` is null until she got it. */
interface Present { token: string; opened: { side: 'left' | 'right'; at: number } | null; released: boolean; closingAt: number | null }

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
const KINDS: PanelKind[] = ['bubble', 'chip', 'dock', 'cmd', 'console'];

const near = (a: Rect, b: Rect) => Math.abs(a.x - b.x) < TOLERANCE && Math.abs(a.y - b.y) < TOLERANCE && Math.abs(a.w - b.w) < TOLERANCE
  && Math.abs(a.h - b.h) < TOLERANCE;
const sameAnchor = (a: AnchorPayload | undefined, b: AnchorPayload) => !!a && JSON.stringify(a) === JSON.stringify(b);
const samePoint = (a: Point | null | undefined, b: Point | null | undefined) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y);
const sameScreens = (a: readonly ScreenInfo[], b: readonly ScreenInfo[]) =>
  sameList(a, b, (x, y) => x.id === y.id && sameRect(x.frame, y.frame) && sameRect(x.visibleFrame, y.visibleFrame));
const sameRequest = (a: PanelRequest, b: PanelRequest) => a.kind === b.kind && a.size.w === b.size.w && a.size.h === b.size.h
  && a.cardInsets.left === b.cardInsets.left && a.cardInsets.right === b.cardInsets.right && a.cardInsets.top === b.cardInsets.top
  && a.cardInsets.bottom === b.cardInsets.bottom && sameRect(a.statusItem ?? null, b.statusItem ?? null)
  && (a.userOffset === b.userOffset || (!!a.userOffset && !!b.userOffset && a.userOffset.side === b.userOffset.side
    && a.userOffset.gap === b.userOffset.gap && a.userOffset.along === b.userOffset.along))
  && samePoint(a.pin, b.pin) && a.pixelsPerCss === b.pixelsPerCss;
const sameLayout = (a: LayoutInput, b: LayoutInput) => sameRect(a.body, b.body) && sameRect(a.head, b.head)
  && sameRect(a.face, b.face) && a.screen === b.screen && a.lastScreen === b.lastScreen && a.docked === b.docked
  && a.scale === b.scale && a.bust === b.bust && a.holdSides === b.holdSides && a.pixelsPerDip === b.pixelsPerDip
  && samePoint(a.mouse, b.mouse) && sameList(a.reserved, b.reserved, sameRect) && sameScreens(a.screens, b.screens)
  && sameList(a.requests, b.requests, sameRequest);
/** With no side waiting to flip and no hidden column, `place` gives the same layout at any later time. */
const resting = (a: SideMemory | null, b: SideMemory | null) => (b === null || (b.candidate === null && b.hiddenAt === null))
  && (a === b || (!!a && !!b && a.side === b.side && a.candidate === b.candidate && a.since === b.since && a.hiddenAt === b.hiddenAt));

function followRadius(height: number, unit: number): number { return Math.max(48 * unit, 0.12 * height); }

function headRadius(height: number, unit: number): number { return Math.max(16 * unit, 0.04 * height); }

function depth(a: Rect, b: Rect): number {
  return Math.max(0, Math.min(Math.min(maxX(a), maxX(b)) - Math.max(a.x, b.x), Math.min(maxY(a), maxY(b)) - Math.max(a.y, b.y)));
}

function distance(a: Rect, b: Rect): number {
  const dx = Math.max(0, b.x - maxX(a), a.x - maxX(b)), dy = Math.max(0, b.y - maxY(a), a.y - maxY(b));
  return Math.sqrt(dx * dx + dy * dy);
}

function attachEdge(f: Rect, side: PanelSide): Rect {
  switch (side) {
    case 'right': return { x: f.x, y: f.y, w: 0, h: f.h };
    case 'left': return { x: maxX(f), y: f.y, w: 0, h: f.h };
    case 'above': return { x: f.x, y: f.y, w: f.w, h: 0 };
    case 'split': return { x: f.x + f.w / 2, y: f.y, w: 0, h: f.h };
    default: return { x: f.x, y: maxY(f), w: f.w, h: 0 };
  }
}

export class DesktopFollow {
  /** The open the wheel went out with, while it is open. */
  openCommand: DesktopCommand | null = null;
  quickInputOpen = false;
  consoleOpen = false;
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
  private readonly tracker: AnchorTracker;
  private memory: SideMemory | null = null;
  private glideUntil: number | null = null;
  private followed: Rect | null = null;
  private followedCapsules: Rect | null = null;
  private headDX: number | null = null;
  private face: Rect | null = null;
  private faceTarget: Rect | null = null;
  private faceAt = 0;
  private scale = 1;
  private unit = 1;
  bust: Bust | null = null;
  private reserved: Rect[] = [];

  reserve(areas: Rect[]) {
    if (areas.length === this.reserved.length && areas.every((r, i) => sameRect(r, this.reserved[i]))) return;
    this.reserved = areas;
    for (const kind of ['bubble', 'chip'] as const) {
      if (this.applied[kind] && !this.pins[kind]) this.placeNow.add(kind);
    }
  }
  private faceSince: number | null = null;
  private anchorBox: Rect | null = null;
  private anchorSince = 0;
  private lastStep = { dx: 0, dy: 0 };
  private capsules: Rect | null = null;
  private applied: Partial<Record<PanelKind, Rect>> = {};
  private placedSize: Partial<Record<PanelKind, { w: number; h: number }>> = {};
  private ratios: Partial<Record<PanelKind, number>> = {};
  private readonly pixelsPerDip: (screen: ScreenInfo) => number;
  private sides: Partial<Record<PanelKind, PanelSide>> = {};
  private movedAt: Partial<Record<PanelKind, number>> = {};
  private anchors: Partial<Record<PanelKind, AnchorPayload>> = {};
  private loggedPhase: string | null = null;
  private readonly offsets: OffsetStore;
  private pins: Partial<Record<PanelKind, { topLeft: { x: number; y: number }; screen: number | null }>> = {};
  private wheel: Rect | null = null;
  private placeNow = new Set<PanelKind>();
  private lastInput: LayoutInput | null = null;
  private laidOut: { input: LayoutInput; placements: Partial<Record<PanelKind, PanelPlacement>>; memory: SideMemory | null; resting: boolean } | null = null;
  private made: Partial<Record<PanelKind, { from: unknown[]; screens: ScreenInfo[]; anchor: AnchorPayload }>> = {};
  private live: Rect | null = null;
  private presented: Present | null = null;
  /** False when it did not reach her, which then is not waited for. */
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
    this.tracker = new AnchorTracker(pixelsPerDip);
  }

  get wantsTicks(): boolean {
    return this.closesOnOutsideClick || KINDS.some((k) => this.panels[k]?.isShown);
  }

  get wheelOpen(): boolean { return this.openCommand !== null; }

  get closesOnOutsideClick(): boolean { return this.consoleOpen || this.wheelOpen; }

  /** Kept on `centre`'s screen; with `at` the page gets `centre` as the wheel's centre. */
  openWheel(centre: Point, screens: ScreenInfo[], at: boolean): void {
    this.log('desk: open ring');
    this.cmdShown = false;
    delete this.applied.cmd;
    const screen = screens.find((x) => contains(x.frame, centre.x, centre.y)) ?? screens[0];
    const ratio = screen ? this.pixelsPerDip(screen) : 1;
    const f = this.wheel = wheelFrame(centre, WHEEL_BOX * ratio, screens, ratio);
    this.openCommand = { kind: 'open', mode: 'ring',
      ...(at && { at: { x: Math.round((centre.x - f.x) / ratio), y: Math.round((maxY(f) - centre.y) / ratio) } }) };
    this.command(this.openCommand);
    this.panels.cmd?.takeKey();
  }

  close(): void {
    if (!this.wheelOpen) return;
    this.log('desk: close ring');
    this.openCommand = this.wheel = null;
    this.command({ kind: 'close' });
    this.panels.cmd?.releaseKey();
  }

  openConsole(statusItem: Rect | null): void {
    const console = this.panels.console, size = console?.contentSize;
    this.log('desk: open console');
    this.consoleOpen = true;
    this.statusItem = statusItem;
    this.consoleShown = false;
    delete this.applied.console;
    this.consoleOldSize = this.consolePlaced ? null : size ?? null;
    this.consoleWaitFrom = null;
    this.consoleCommand({ kind: 'openConsole' });
    console?.takeKey();
  }

  closeConsole(): void {
    if (!this.consoleOpen) return;
    this.log('desk: close console');
    this.consoleOpen = false;
    this.consoleShown = false;
    this.consoleCommand({ kind: 'close' });
    this.panels.console?.releaseKey();
  }

  /** A bare `close` goes out without a wheel too, so a page that kept its last open starts afresh; `first` goes out just before
   *  the open. */
  openQuickInput(first?: DesktopCommand): void {
    this.log('desk: open quick input');
    if (this.wheelOpen) this.close();
    else this.command({ kind: 'close' });
    this.closeConsole();
    if (first) this.command(first);
    this.quickInputOpen = true;
    this.command({ kind: 'open', mode: 'input' });
    this.panels.bubble?.takeKey();
  }

  closeQuickInput(): void {
    this.quickInputOpen = false;
    this.panels.bubble?.releaseKey();
  }

  tick(input: AnchorInput, mouse: Point): void {
    if (input.placement) this.scale = input.placement.w / 540;
    const snapshot = this.tracker.update(input), { screens, now } = input;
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
        this.consoleOpen = false;
        this.consoleShown = false;
      }
    }
    const docked: DockReason | null = typeof snapshot.phase === 'object' ? snapshot.phase.docked : null;
    const phase = docked ? `docked(${docked})` : 'following';
    if (phase !== this.loggedPhase) {
      this.loggedPhase = phase;
      this.log(`desk: anchor ${phase}`);
    }
    const frozen = KINDS.some((k) => this.panels[k]?.isShown && (this.panels[k]!.isFrozen || this.panels[k]!.isKey));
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
    const shown = KINDS.filter((k) => this.panels[k]?.isShown && this.panels[k]!.contentSize !== null && !(k === 'console' && consoleWaits));
    for (const kind of KINDS) {
      if (shown.includes(kind)) continue;
      delete this.applied[kind];
      delete this.placedSize[kind];
      delete this.sides[kind];
    }
    const lastHead = this.followed && this.head(this.followed);
    const home = layoutScreen({ head: lastHead, screen: snapshot.screen?.id ?? null, lastScreen: snapshot.lastScreen?.id ?? null, screens, mouse });
    this.unit = home ? this.pixelsPerDip(home) : 1;
    for (const kind of KINDS) {
      const f = this.applied[kind], on = (f && screens.find((s) => contains(s.frame, midX(f), midY(f)))) || home;
      this.ratios[kind] = on ? this.pixelsPerDip(on) : 1;
    }

    let next: FollowState;
    if (docked) next = 'docked';
    else if (snapshot.phase === 'dragging') next = 'dragging';
    else if (snapshot.phase === 'moving') next = 'moving';
    else next = this.glideUntil !== null && now < this.glideUntil ? 'glide' : 'settled';
    if (frozen) next = 'frozen';
    let follow = next !== 'frozen' && next !== 'moving' && !snapshot.stalled;
    const previous = this.capsules;
    if (snapshot.body) this.capsules = snapshot.body;
    const step = previous && this.capsules ? { dx: midX(this.capsules) - midX(previous), dy: midY(this.capsules) - midY(previous) } : { dx: 0, dy: 0 };
    let liveBox = snapshot.settledBody;
    if (snapshot.phase === 'moving' && this.followed && this.followedCapsules && snapshot.body) {
      liveBox = offset(this.followed, midX(snapshot.body) - midX(this.followedCapsules), midY(snapshot.body) - midY(this.followedCapsules));
    }
    if (!docked && liveBox) this.live = liveBox;
    const screenId = snapshot.screen?.id;
    if (screenId != null) {
      for (const kind of KINDS) {
        const pin = this.pins[kind];
        if (pin && pin.screen !== null && pin.screen !== screenId) delete this.pins[kind];
      }
    }
    const box = snapshot.settledBody;
    const face = box && keepOutOf('bubble', box, this.face ? headTop(this.face) : this.head(box), this.scale, this.bust, this.face, this.unit);
    const onFace = !!face && this.attached(shown).some((p) => p.kind === 'bubble' && depth(p.card, face) > FACE_SLACK * this.unit);
    this.faceSince = onFace ? this.faceSince ?? now : null;
    if (!sameRect(box, this.anchorBox)) {
      this.anchorBox = box;
      this.anchorSince = now;
    }
    // The settled panels wait for her box to hold, so they never go to one it passed.
    if (input.placement && now - this.anchorSince < ANCHOR_SETTLE && (next === 'settled' || next === 'glide')) follow = false;
    if (box) {
      const take = (b: Rect) => {
        this.followed = b;
        this.followedCapsules = snapshot.body;
        this.headDX = snapshot.head ? midX(snapshot.head) - box.x : null;
      };
      if (!this.followed || docked || next === 'dragging') take(box);
      else if (follow && this.leavesDeadZone(box, shown, screens, now)) take(box);
      else if (next === 'moving' && !snapshot.stalled && liveBox && this.tagsAlong(liveBox, step, shown)) {
        take(liveBox);
        follow = true;
      }
    } else {
      this.followed = null;
      this.followedCapsules = null;
    }
    this.lastStep = step;
    const faceWas = this.face, liveHead = snapshot.liveHead;
    if (!liveHead || !this.followed) this.face = this.faceTarget = null;
    else if (!this.face || !this.faceTarget || docked || next === 'dragging') this.face = this.faceTarget = liveHead;
    else if (!frozen && !snapshot.stalled) {
      const t = this.faceTarget;
      if (Math.hypot(midX(liveHead) - midX(t), midY(liveHead) - midY(t)) > headRadius(this.followed.h, this.unit)) this.faceTarget = liveHead;
      const to = this.faceTarget, f = this.face, a = 1 - Math.exp(-Math.max(0, now - this.faceAt) / HEAD_EASE);
      this.face = shift(f, to) < TOLERANCE ? to
        : { x: f.x + (to.x - f.x) * a, y: f.y + (to.y - f.y) * a, w: f.w + (to.w - f.w) * a, h: f.h + (to.h - f.h) * a };
    }
    this.faceAt = now;
    const eases = !sameRect(faceWas, this.face);
    const resized = new Set(shown.filter((k) => {
      const a = this.placedSize[k], s = this.size(k);
      return !!a && (a.w !== s.w || a.h !== s.h);
    }));

    let placements: Partial<Record<PanelKind, PanelPlacement>> = {};
    const layout: LayoutInput = {
      reserved: this.reserved, body: this.followed, head: this.followed && this.head(this.followed), screen: snapshot.screen?.id ?? null,
      lastScreen: snapshot.lastScreen?.id ?? null, screens, docked, mouse, now, scale: this.scale, bust: this.bust, memory: this.memory,
      face: this.face, holdSides: this.face !== null && snapshot.phase === 'moving', pixelsPerDip: this.pixelsPerDip,
      requests: shown.map((kind) => ({ kind, size: this.size(kind), cardInsets: this.insets(kind),
        pixelsPerCss: this.ratios[kind]!,
        userOffset: this.offsets.get(kind), pin: kind === 'cmd' && this.wheel ? { x: this.wheel.x, y: maxY(this.wheel) } : this.pins[kind]?.topLeft ?? null,
        ...(kind === 'console' ? { statusItem: this.statusItem } : {}) })),
    };
    this.lastInput = layout;
    const pending = resized.size > 0 || this.placeNow.size > 0 || shown.some((k) => !this.applied[k]);
    if (follow || eases || pending) {
      const last = this.laidOut;
      if (!pending && last !== null && last.memory === this.memory && last.resting && sameLayout(last.input, layout)) placements = last.placements;
      else {
        const result = place(layout);
        placements = result.placements;
        this.laidOut = { input: layout, placements, memory: result.memory, resting: resting(this.memory, result.memory) };
        this.memory = result.memory;
      }
    }

    const bubbleHeld = this.stepPresent(shown, placements.bubble, now);
    const carried = this.placeNow;
    this.placeNow = new Set();
    let glided = false;
    for (const kind of shown) {
      const panel = this.panels[kind], placement = placements[kind];
      if (!panel || !placement || panel.isDragging || (kind === 'bubble' && bubbleHeld)) continue;
      const target = placement.frame, current = this.applied[kind];
      if (current) {
        if (resized.has(kind)) {
          if (now - (this.movedAt[kind] ?? -Infinity) < RESIZE_INTERVAL) continue;
          panel.move(target, true);
        } else {
          const along = eases && (kind === 'bubble' || kind === 'chip');
          if ((!follow && !along && !carried.has(kind)) || near(current, target)) continue;
          if (next === 'dragging' || (along && placement.side === this.sides[kind])) panel.move(target, false);
          else {
            panel.move(target, true);
            glided = true;
          }
        }
      } else {
        panel.move(target, false);
      }
      this.applied[kind] = target;
      this.placedSize[kind] = this.size(kind);
      this.sides[kind] = placement.side;
      this.movedAt[kind] = now;
      if (kind === 'console') this.consolePlaced = true;
    }
    if (glided) {
      this.glideUntil = now + GLIDE;
      if (next === 'settled') next = 'glide';
    }

    for (const kind of shown) {
      const panel = this.panels[kind]!;
      const last = this.anchors[kind], placement = placements[kind];
      let anchor: AnchorPayload, checked = false;
      if (next === 'dragging' && last) anchor = { ...last, state: 'dragging' };
      else if (placement) {
        const head = this.face && (kind === 'bubble' || kind === 'chip') ? headTop(this.face) : snapshot.head;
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
      if (shown.includes(kind) || !panel || !last || last.docked === docked) continue;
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
    } else if (distance(frame, live) > PIN_DISTANCE * u) {
      this.offsets.clear(kind);
      this.pins[kind] = { topLeft: { x: frame.x, y: maxY(frame) }, screen: this.lastInput?.screen ?? null };
    } else {
      const face = kind === 'bubble' || kind === 'chip' ? this.face : null;
      const head = face ? headTop(face) : this.head(live);
      const o = userOffset(frame, keepOutOf(kind, live, head, this.scale, this.bust, face, u), head);
      o.gap = Math.min(o.gap, MAX_USER_GAP * u);
      this.offsets.set(kind, o);
      this.sides[kind] = o.side;
    }
    this.followed = live;
    this.followedCapsules = this.capsules;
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
    this.presented ??= { token, opened: null, released: false, closingAt: null };
  }

  dismissPresent(): void {
    const p = this.presented;
    if (!p || p.closingAt !== null) return;
    if (p.opened && this.onPresent(p.token, p.opened.side, false)) p.closingAt = this.lastInput!.now;
    else this.presented = null;
  }

  stroke(token: string): void {
    const p = this.presented;
    if (p?.token !== token || !p.opened) return;
    if (p.closingAt !== null) this.presented = null;
    else p.released = true;
  }

  /** True while the bubble waits for her gesture. */
  private stepPresent(shown: PanelKind[], placement: PanelPlacement | undefined, now: number): boolean {
    const p = this.presented, showing = this.panels.bubble?.isShown === true;
    if (!p) return false;
    if (p.closingAt !== null) {
      if (!showing || now - p.closingAt >= PRESENT_CLOSE_WAIT) {
        this.presented = null;
        return false;
      }
    } else if (p.opened) {
      if (!showing) {
        this.presented = null;
        this.onPresent(p.token, p.opened.side, false);
        return false;
      }
      if (now - p.opened.at >= PRESENT_OPEN_WAIT) p.released = true;
    } else {
      if (!shown.includes('bubble')) return false;
      if (!placement) return true;
      const side = this.screenSide(placement.frame, placement.side);
      if (!this.onPresent(p.token, side, true)) {
        this.presented = null;
        return false;
      }
      p.opened = { side, at: now };
    }
    return !p.released;
  }

  placedCard(kind: PanelKind): { card: Rect; side: PanelSide } | null {
    const f = this.applied[kind], side = this.sides[kind];
    return f && side ? { card: cardIn(this.insets(kind), f), side } : null;
  }

  sideOf(kind: PanelKind): 'left' | 'right' | null {
    const f = this.applied[kind], side = this.sides[kind];
    return f && side ? this.screenSide(f, side) : null;
  }

  private screenSide(frame: Rect, side: PanelSide): 'left' | 'right' {
    return side === 'left' || side === 'right' ? side : midX(frame) < (this.followed ? midX(this.followed) : midX(frame)) ? 'left' : 'right';
  }

  private defaultSlot(kind: PanelKind, body: Rect): Rect | null {
    const input = this.lastInput;
    if (!input || !input.requests.some((r) => r.kind === kind)) return null;
    const p = place({ ...input, body, head: this.head(body),
      requests: input.requests.map((r) => (r.kind === kind ? { ...r, userOffset: null, pin: null } : r)) }).placements[kind];
    return p && p.docked === null ? p.frame : null;
  }

  private head(box: Rect): Rect {
    return { x: box.x + (this.headDX ?? box.w / 2), y: maxY(box), w: 0, h: 0 };
  }

  private insets(kind: PanelKind): CardInsets {
    const i = this.panels[kind]?.cardInsets ?? fallbackInsets(kind), r = this.ratios[kind] ?? 1;
    return { left: i.left * r, right: i.right * r, top: i.top * r, bottom: i.bottom * r };
  }

  private size(kind: PanelKind): { w: number; h: number } {
    const page = this.panels[kind]?.contentSize ?? { w: 0, h: 0 }, r = this.ratios[kind] ?? 1;
    const size = { w: page.w * r, h: page.h * r };
    const a = this.placedSize[kind];
    return a && Math.abs(a.w - size.w) < SIZE_STEP * r && Math.abs(a.h - size.h) < SIZE_STEP * r ? a : size;
  }

  private attached(shown: PanelKind[]): { kind: PanelKind; frame: Rect; card: Rect; side: PanelSide }[] {
    return shown.filter((kind) => kind !== 'cmd').flatMap((kind) => {
      const f = this.applied[kind], s = this.sides[kind];
      if (this.pins[kind] || !f || !s || !['left', 'right', 'above', 'below', 'split'].includes(s)) return [];
      return [{ kind, frame: f, card: cardIn(this.insets(kind), f), side: s }];
    });
  }

  private leavesDeadZone(box: Rect, shown: PanelKind[], screens: ScreenInfo[], now: number): boolean {
    if (!this.followed || shown.length === 0) return true;
    if (shift(box, this.followed) > followRadius(box.h, this.unit)) return true;
    const head = this.head(box);
    if (this.faceSince !== null && now - this.faceSince >= FACE_HOLD) return true;
    const screen = screens.find((s) => head.x >= s.frame.x && head.x < maxX(s.frame) && head.y >= s.frame.y && head.y < maxY(s.frame));
    if (!screen) return false;
    const u = this.unit, v = inset(screen.visibleFrame, EDGE * u);
    for (const p of this.attached(shown)) {
      if (p.kind !== 'bubble') continue;
      const k = keepOutOf(p.kind, box, head, this.scale, this.bust, null, u);
      const i = this.insets(p.kind);
      const reachIn = GAP * u - facingInset(i, p.side);
      const w = reachIn + p.frame.w + GAP * u, h = reachIn + p.frame.h;
      if (p.side === 'right' && maxX(v) - maxX(k) < w) return true;
      if (p.side === 'left' && k.x - v.x < w) return true;
      if (p.side === 'above' && maxY(v) - maxY(k) < h) return true;
      if (p.side === 'below' && k.y - v.y < h) return true;
    }
    return false;
  }

  private tagsAlong(live: Rect, step: { dx: number; dy: number }, shown: PanelKind[]): boolean {
    const followed = this.followed!;
    const far = 2 * followRadius(followed.h, this.unit);
    const paced = step.dx * this.lastStep.dx + step.dy * this.lastStep.dy > 0;
    const next = offset(live, step.dx, step.dy);
    const face = paced ? keepOutOf('bubble', next, this.head(next), this.scale, this.bust, null, this.unit) : null;
    for (const p of this.attached(shown)) {
      if (p.kind === 'bubble' && face && overlaps(p.card, face)) return true;
      const edge = attachEdge(p.card, p.side);
      if (distance(this.head(live), edge) - distance(this.head(followed), edge) > far) return true;
    }
    return false;
  }
}
