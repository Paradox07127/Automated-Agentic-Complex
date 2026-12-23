import { CHIP_COLUMN, CHIP_PANEL, CONSOLE_LIFT } from '../../../../protocol/ui-bridge/desktop.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { boxContains, boxUnion } from './c3.ts';
import { maxX, maxY, midX, midY, type Point, type Rect, type ScreenInfo } from './placement.ts';

export type PanelKind = 'bubble' | 'chip' | 'dock' | 'cmd' | 'console';
export type DockReason = 'hidden' | 'fullscreen' | 'offscreen' | 'stale' | 'noroom';
/** `split`, the dock's only: its frame spans her, a column of buttons at each end. */
export type PanelSide = 'left' | 'right' | 'above' | 'below' | 'corner' | 'menubar' | 'status' | 'mouse' | 'split';

export interface CardInsets { left: number; right: number; top: number; bottom: number }

/** Until the page reports its card: the pages' CSS paddings. */
export function fallbackInsets(kind: PanelKind): CardInsets {
  if (kind === 'chip') {
    const side = (CHIP_PANEL.width - CHIP_COLUMN.width) / 2;
    return { left: side, right: side, top: 4, bottom: CHIP_PANEL.height - CHIP_COLUMN.height - 4 };
  }
  if (kind === 'cmd' || kind === 'console') return { left: 16, right: 16, top: 16, bottom: 28 };
  return kind === 'bubble' ? { left: 16, right: 16, top: 22, bottom: 16 } : { left: 16, right: 16, top: 16, bottom: 16 };
}

export function insetsOf(card: Rect, size: { w: number; h: number }): CardInsets {
  return { left: card.x, right: size.w - (card.x + card.w), top: card.y, bottom: size.h - (card.y + card.h) };
}

export function cardIn(i: CardInsets, f: Rect): Rect {
  return { x: f.x + i.left, y: f.y + i.bottom, w: f.w - i.left - i.right, h: f.h - i.top - i.bottom };
}

export function facingInset(i: CardInsets, side: PanelSide): number {
  return side === 'left' ? i.right : side === 'above' ? i.bottom : side === 'below' ? i.top : i.left;
}

/** `gap` out from `side` of her keep-out, `along` it from her head top. */
export interface UserOffset { side: PanelSide; gap: number; along: number }

function offsetFrame(o: UserOffset, size: { w: number; h: number }, k: Rect, head: Rect): Rect {
  const { w, h } = size;
  switch (o.side) {
    case 'left': return { x: k.x - o.gap - w, y: maxY(head) + o.along, w, h };
    case 'above': return { x: midX(head) + o.along, y: maxY(k) + o.gap, w, h };
    case 'below': return { x: midX(head) + o.along, y: k.y - o.gap - h, w, h };
    default: return { x: maxX(k) + o.gap, y: maxY(head) + o.along, w, h };
  }
}

export function userOffset(f: Rect, k: Rect, head: Rect): UserOffset {
  const gaps: [PanelSide, number][] = [['right', f.x - maxX(k)], ['left', k.x - maxX(f)], ['above', f.y - maxY(k)], ['below', k.y - maxY(f)]];
  const [side, gap] = gaps.reduce((a, b) => (b[1] > a[1] ? b : a));
  return { side, gap, along: side === 'left' || side === 'right' ? f.y - maxY(head) : f.x - midX(head) };
}

export interface PanelRequest {
  kind: PanelKind; size: { w: number; h: number }; cardInsets: CardInsets; statusItem?: Rect | null;
  userOffset: UserOffset | null; /** The top-left corner. */ pin: Point | null; pixelsPerCss: number;
}

/** The side the bubble and chip share, and the one waiting to replace it since `since`. */
export interface SideMemory { side: PanelSide | null; candidate: PanelSide | null; since: number; hiddenAt: number | null }

export interface LayoutInput {
  reserved: readonly Rect[];
  body: Rect | null;
  /** Null only without `body`. */
  head: Rect | null;
  screen: number | null;
  lastScreen: number | null;
  screens: ScreenInfo[];
  docked: DockReason | null;
  mouse: Point;
  requests: PanelRequest[];
  memory: SideMemory | null;
  /** Seconds. */
  now: number;
  scale: number;
  bust: Bust | null;
  /** Her head capsule's disc, which the bubble and chip go by. */
  face: Rect | null;
  holdSides: boolean;
  pixelsPerDip: (screen: ScreenInfo) => number;
}

/** Shares of her box's height from its bottom. */
export interface Bust { face: [number, number] }

export interface PanelPlacement { frame: Rect; side: PanelSide; docked: DockReason | null; far: boolean }

export const EDGE = 8;
export const GAP = 8;
/** CSS px: HeadBubble `.acts` is 8 off the card, Bubble `.act` 24 high. */
const ACTS_ROW = 32;
const HYSTERESIS = 40;
const SIDE_DELAY = 0.5;
const SIDE_MEMORY = 600;
const FAR_DISTANCE = 240;
const KEEP_OUT_MARGIN = 8;
const FACE_HALF_WIDTH = 60;
/** Share of her box's height from its bottom. */
export const CHEST = 0.57;
/** Shares of her box's height, `from` and `to` from its bottom, `half` either side of her head top. */
const TORSO = { from: 0.45, to: 0.86, half: 0.12 } as const;
const FACE = { from: 0.84, to: 1, half: 0.06 } as const;
/** As macOS hangs its menu bar panels. */
const CONSOLE_DROP = 4;

export const inset = (r: Rect, d: number): Rect => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });

function keepOut(body: Rect, unit: number): Rect {
  return inset(body, -KEEP_OUT_MARGIN * unit);
}

function torsoAndFace(body: Rect, head: Rect, bust: Bust | null): { torso: Rect; face: Rect } {
  const tall = bust ? (bust.face[1] - bust.face[0]) * body.h / (FACE.to - FACE.from) : body.h;
  const box = (from: number, to: number, half: number): Rect =>
    ({ x: midX(head) - half * tall, y: body.y + from * body.h, w: 2 * half * tall, h: (to - from) * body.h });
  return bust ? { torso: box(0, bust.face[0], TORSO.half), face: box(bust.face[0], bust.face[1], FACE.half) }
    : { torso: box(TORSO.from, TORSO.to, TORSO.half), face: box(FACE.from, FACE.to, FACE.half) };
}

export function keepOutOf(kind: PanelKind, body: Rect, head: Rect, scale: number, bust: Bust | null, face: Rect | null,
  unit: number): Rect {
  const m = KEEP_OUT_MARGIN * unit;
  if (kind === 'dock') {
    const { torso: t, face: f } = torsoAndFace(body, head, bust);
    return inset(boxUnion(t, f), -m);
  }
  const k = keepOut(body, unit);
  if (kind !== 'bubble' && kind !== 'chip') return k;
  const a = Math.max(FACE_HALF_WIDTH * scale, bust ? torsoAndFace(body, head, bust).face.w / 2 : 0);
  if (!face) return { x: midX(head) - a, y: k.y, w: 2 * a, h: k.h };
  const fa = Math.max(a, face.w / 2 + m), y = Math.min(k.y, face.y - m);
  return { x: midX(face) - fa, y, w: 2 * fa, h: maxY(face) + m - y };
}

export function headTop(face: Rect): Rect {
  return { x: midX(face), y: maxY(face), w: 0, h: 0 };
}

export function overlaps(a: Rect, b: Rect): boolean {
  return Math.min(maxX(a), maxX(b)) - Math.max(a.x, b.x) > 0.001 && Math.min(maxY(a), maxY(b)) - Math.max(a.y, b.y) > 0.001;
}

export function inside(f: Rect, v: Rect): boolean {
  return f.x >= v.x - 0.001 && maxX(f) <= maxX(v) + 0.001 && f.y >= v.y - 0.001 && maxY(f) <= maxY(v) + 0.001;
}

export function layoutScreen(input: Pick<LayoutInput, 'head' | 'screen' | 'lastScreen' | 'screens' | 'mouse'>): ScreenInfo | null {
  const { screens: s, head } = input;
  if (head) {
    const hit = s.find((x) => boxContains(x.frame, { x: midX(head), y: midY(head) }));
    if (hit) return hit;
  }
  for (const id of [input.screen, input.lastScreen]) {
    const hit = s.find((x) => x.id === id);
    if (hit) return hit;
  }
  return s.find((x) => boxContains(x.frame, input.mouse)) ?? s[0] ?? null;
}

const KINDS: PanelKind[] = ['bubble', 'dock', 'chip', 'cmd', 'console'];

export function wheelFrame(at: Point, size: number, screens: ScreenInfo[], unit: number): Rect {
  const s = screens.find((x) => boxContains(x.frame, at)) ?? screens[0];
  const v = s ? inset(s.visibleFrame, EDGE * unit) : { x: at.x - size / 2, y: at.y - size / 2, w: size, h: size };
  return { x: clamp(at.x - size / 2, v.x, maxX(v) - size), y: clamp(at.y - size / 2, v.y, maxY(v) - size), w: size, h: size };
}

export function place(input: LayoutInput): { placements: Partial<Record<PanelKind, PanelPlacement>>; memory: SideMemory | null } {
  const { requests, now } = input;
  const screen = layoutScreen(input);
  let memory = input.memory;
  if (!screen) return { placements: {}, memory };
  if (memory) {
    if (!requests.some((r) => r.kind === 'bubble' || r.kind === 'chip')) memory = { ...memory, hiddenAt: memory.hiddenAt ?? now };
    else if (memory.hiddenAt !== null && now - memory.hiddenAt >= SIDE_MEMORY) memory = null;
    else memory = { ...memory, hiddenAt: null };
  }
  const pass = new Pass(input, screen, memory);
  for (const kind of KINDS) {
    const request = requests.find((r) => r.kind === kind);
    if (!request) continue;
    pass.out[kind] = pass.place(request);
    if (kind === 'dock') pass.liftBubble();
  }
  return { placements: pass.out, memory: pass.memory };
}

class Pass {
  readonly input: LayoutInput;
  memory: SideMemory | null;
  readonly screen: ScreenInfo;
  /** The screen's placement units per point. */
  readonly u: number;
  readonly v: Rect;
  readonly out: Partial<Record<PanelKind, PanelPlacement>> = {};

  constructor(input: LayoutInput, screen: ScreenInfo, memory: SideMemory | null) {
    this.input = input;
    this.memory = memory;
    this.screen = screen;
    this.u = input.pixelsPerDip(screen);
    this.v = inset(screen.visibleFrame, EDGE * this.u);
  }

  private request(kind: PanelKind): PanelRequest | undefined {
    return this.input.requests.find((x) => x.kind === kind);
  }

  private faceOf(kind: PanelKind): Rect | null {
    return kind === 'bubble' || kind === 'chip' ? this.input.face : null;
  }

  private headOf(kind: PanelKind): Rect | null {
    const face = this.faceOf(kind);
    return face ? headTop(face) : this.input.head;
  }

  private blocked(r: PanelRequest, frame: Rect): boolean {
    return this.input.reserved.some((area) => overlaps(area, cardIn(r.cardInsets, frame)));
  }

  place(r: PanelRequest): PanelPlacement {
    if (r.kind === 'console') return this.placed(this.consoleFrame(r), 'status', r);
    const { body, docked, scale, bust } = this.input, head = this.headOf(r.kind);
    if (docked !== null || !head || !body) {
      if (r.kind === 'bubble' && this.memory) this.memory = { ...this.memory, candidate: null };
      return this.dockedPlacement(r, docked ?? 'hidden');
    }
    const k = keepOutOf(r.kind, body, head, scale, bust, this.faceOf(r.kind), this.u);
    if (r.pin) {
      const f = { x: r.pin.x, y: r.pin.y - r.size.h, w: r.size.w, h: r.size.h };
      return { frame: f, side: Pass.sideOf(cardIn(r.cardInsets, f), k), docked: null, far: true };
    }
    const dragged = r.userOffset && this.dragged(r, r.userOffset, k, head);
    if (dragged && !this.blocked(r, dragged)) {
      const side = Pass.sideOf(cardIn(r.cardInsets, dragged), k);
      if (r.kind === 'bubble') this.memory = { side, candidate: null, since: 0, hiddenAt: null };
      return this.placed(dragged, side, r);
    }
    if (r.kind === 'dock') return this.dock(r, k, body, head);
    return r.kind === 'chip' ? this.chip(r, k, head) : this.column(r, k, head);
  }

  /** The side with more room first, then that side while it fits with `GAP` to spare; another replaces it with `HYSTERESIS` more
   *  room after `SIDE_DELAY`, or at once when the panel no longer fits. */
  column(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const now = this.input.now, v = this.v, gap = GAP * this.u;
    const frame = (s: PanelSide) => {
      const f = this.beside(s, r, k, maxY(head), midX(head));
      return f && !this.blocked(r, f) ? f : null;
    };
    const reach = (s: PanelSide) => gap + r.size.w - facingInset(r.cardInsets, s);
    const room: Record<string, number> = { left: k.x - v.x, right: maxX(v) - maxX(k) };
    const chip = r.kind === 'bubble' ? this.input.requests.find((x) => x.kind === 'chip' && !x.pin && !x.userOffset) : undefined;
    const fits = (s: PanelSide) => room[s]! >= reach(s) + gap && (!chip || this.beside(s, chip, k, 0, 0) !== null);
    const roomier: PanelSide = room.right! >= room.left! ? 'right' : 'left';
    const other: PanelSide = roomier === 'left' ? 'right' : 'left';
    let mem: SideMemory = this.memory ?? { side: null, candidate: null, since: 0, hiddenAt: null };
    let order: PanelSide[];
    const s = mem.side;
    if (s === 'left' || s === 'right') {
      const kept = this.input.holdSides ? frame(s) : null;
      if (kept) {
        this.memory = { ...mem, candidate: null };
        return this.placed(kept, s, r);
      }
      const o: PanelSide = s === 'left' ? 'right' : 'left';
      if (!fits(s) && fits(o) && room[o]! >= room[s]! + HYSTERESIS * this.u && frame(o) !== null) {
        if (mem.candidate !== o) mem = { ...mem, candidate: o, since: now };
        const held = frame(s);
        if (now - mem.since < SIDE_DELAY && room[s]! >= reach(s) && held) {
          this.memory = mem;
          return this.placed(held, s, r);
        }
        order = [o, s];
      } else {
        mem = { ...mem, candidate: null };
        order = [s, o];
      }
    } else {
      order = [...[roomier, other].filter(fits), ...(s === null ? [] : [s]), roomier, other];
    }
    for (const side of [...order, 'above', 'below'] as PanelSide[]) {
      const f = frame(side);
      if (!f) continue;
      this.memory = side === mem.side ? mem : { side, candidate: null, since: 0, hiddenAt: mem.hiddenAt };
      return this.placed(f, side, r);
    }
    this.memory = { side: 'corner', candidate: null, since: 0, hiddenAt: null };
    return this.noRoom(r);
  }

  /** `r.size` is one column's page: split, a column each side of her, the frame spanning both. */
  dock(r: PanelRequest, k: Rect, body: Rect, head: Rect): PanelPlacement {
    const i = r.cardInsets;
    const top = midY(torsoAndFace(body, head, this.input.bust).torso) + (r.size.h - i.top - i.bottom) / 2;
    const at = (s: PanelSide) => this.beside(s, r, k, top, midX(body));
    const left = at('left'), right = at('right');
    const side: PanelSide = left && right ? 'split' : left ? 'left' : right ? 'right' : 'above';
    const f = left && right ? { ...left, w: maxX(right) - left.x } : left ?? right ?? at('above');
    return f ? this.placed(f, side, r) : this.noRoom(r);
  }

  /** Under the bubble's hover row on its side, or beside her head without one, else above her. */
  chip(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const by = this.out.bubble;
    if (!by || by.docked !== null) {
      const p = this.column(r, k, head);
      return p.side === 'left' || p.side === 'right' ? p : this.above(r, k, head);
    }
    if (by.side === 'left' || by.side === 'right') {
      const f = this.beside(by.side, r, k, maxY(head), midX(head)), b = this.request('bubble')!;
      const y = cardIn(b.cardInsets, by.frame).y - (ACTS_ROW + GAP) * b.pixelsPerCss + r.cardInsets.top - r.size.h;
      if (f && y >= this.v.y && !this.blocked(r, { ...f, y })) return this.placed({ ...f, y }, by.side, r);
    }
    return this.above(r, k, head);
  }

  above(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const { w, h } = r.size, v = this.v, i = r.cardInsets, by = this.out.bubble, b = this.request('bubble');
    const bubbleCard = b && by?.docked === null ? cardIn(b.cardInsets, by.frame) : null;
    let y = maxY(k) + GAP * this.u - i.bottom;
    if (bubbleCard && by!.side === 'above') y = Math.max(y, maxY(bubbleCard) + (ACTS_ROW + GAP) * b!.pixelsPerCss - i.bottom);
    const covers = (f: Rect) => this.blocked(r, f) || overlaps(cardIn(i, f), k) || (bubbleCard !== null && overlaps(cardIn(i, f), bubbleCard));
    const f = { x: clamp(midX(head) - (w - i.left - i.right) / 2 - i.left, v.x, maxX(v) - w), y: clamp(y, v.y, maxY(v) - h), w, h };
    if (!covers(f)) return this.placed(f, 'above', r);
    const under = this.beside('below', r, k, 0, midX(head));
    return under && !covers(under) ? this.placed(under, 'below', r) : this.noRoom(r);
  }

  /** A bubble's card that meets the dock's column on its side moves up over it. */
  liftBubble(): void {
    const b = this.out.bubble, d = this.out.dock!, r = this.request('bubble'), dr = this.request('dock')!;
    if (!b || (b.side !== 'left' && b.side !== 'right') || d.docked !== null || (d.side !== b.side && d.side !== 'split') || !r || r.pin) return;
    let dock = cardIn(dr.cardInsets, d.frame);
    if (d.side === 'split') {
      const w = dr.size.w - dr.cardInsets.left - dr.cardInsets.right;
      dock = b.side === 'left' ? { ...dock, w } : { ...dock, x: maxX(dock) - w, w };
    }
    if (!overlaps(cardIn(r.cardInsets, b.frame), dock)) return;
    const f = { ...b.frame, y: Math.min(maxY(dock) + GAP * this.u - r.cardInsets.bottom, maxY(this.v) - b.frame.h) };
    this.out.bubble = this.blocked(r, f) ? this.noRoom(r) : this.placed(f, b.side, r);
  }

  dragged(r: PanelRequest, o: UserOffset, k: Rect, head: Rect): Rect | null {
    const f = offsetFrame(o, r.size, k, head), v = this.v;
    const c = { ...f, x: clamp(f.x, v.x, maxX(v) - f.w), y: clamp(f.y, v.y, maxY(v) - f.h) };
    return inside(c, v) && !overlaps(cardIn(r.cardInsets, c), k) ? c : null;
  }

  static sideOf(f: Rect, k: Rect): PanelSide {
    if (f.x >= maxX(k) - 0.001) return 'right';
    if (maxX(f) <= k.x + 0.001) return 'left';
    return f.y >= maxY(k) - 0.001 ? 'above' : 'below';
  }

  consoleFrame(r: PanelRequest): Rect {
    const item = r.statusItem ?? null;
    const s = (item && this.input.screens.find((x) => boxContains(x.frame, { x: midX(item), y: midY(item) }))) || this.screen;
    const u = this.input.pixelsPerDip(s), v = inset(s.visibleFrame, EDGE * u);
    const { w, h } = r.size;
    const x = Math.max(Math.min(item ? maxX(item) : maxX(v), maxX(v)) - w, v.x);
    // A button in a taskbar at the bottom (Windows) has the card stand on the taskbar.
    if (item && midY(item) < midY(s.frame)) return { x, y: Math.max(maxY(item), s.visibleFrame.y) + CONSOLE_LIFT * u, w, h };
    return { x, y: (item ? item.y : maxY(s.visibleFrame)) - CONSOLE_DROP * u - h, w, h };
  }

  dockedPlacement(r: PanelRequest, reason: DockReason): PanelPlacement {
    const { w, h } = r.size, v = this.v;
    if (r.kind === 'bubble' || r.kind === 'chip') {
      return { frame: { x: midX(v) - w / 2, y: maxY(v) - h, w, h }, side: 'menubar', docked: reason, far: false };
    }
    if (r.kind === 'cmd') {
      const s = (this.input.screens.find((x) => boxContains(x.frame, this.input.mouse)) ?? this.input.screens[0]!).visibleFrame;
      return { frame: { x: midX(s) - w / 2, y: midY(s) - h / 2, w, h }, side: 'mouse', docked: reason, far: false };
    }
    return { frame: this.corner(r.size), side: 'corner', docked: reason, far: false };
  }

  noRoom(r: PanelRequest): PanelPlacement {
    return { frame: this.corner(r.size), side: 'corner', docked: 'noroom', far: false };
  }

  corner(size: { w: number; h: number }): Rect {
    const { w, h } = size, v = this.v, { body, reserved } = this.input;
    const tr = { x: maxX(v) - w, y: maxY(v) - h, w, h }, tl = { x: v.x, y: maxY(v) - h, w, h }, br = { x: maxX(v) - w, y: v.y, w, h };
    const console = this.request('console');
    const avoid = [body && keepOut(body, this.u), this.out.bubble?.frame, this.out.dock?.frame, console && this.consoleFrame(console)]
      .filter((x): x is Rect => !!x);
    const free = (f: Rect, areas: readonly Rect[]) => !areas.some((a) => overlaps(f, a));
    const clear = reserved.length > 0 ? [tr, tl, br, { ...br, x: v.x }].find((f) => free(f, avoid) && free(f, reserved)) : undefined;
    return clear ?? [tr, tl].find((f) => free(f, avoid)) ?? br;
  }

  placed(f: Rect, side: PanelSide, r: PanelRequest): PanelPlacement {
    const head = this.headOf(r.kind), c = cardIn(r.cardInsets, f);
    const far = !!head && Math.hypot(Math.max(c.x - midX(head), 0, midX(head) - maxX(c)), Math.max(c.y - midY(head), 0, midY(head) - maxY(c)))
      > FAR_DISTANCE * this.u;
    return { frame: f, side, docked: null, far };
  }

  /** `r`'s card `GAP` out from `side` of the keep-out `k`: beside it with its top at `top`, above or below it centred on `mx`,
   *  the free axis clamped into the visible frame; null without the room. */
  beside(side: PanelSide, r: PanelRequest, k: Rect, top: number, mx: number): Rect | null {
    const { w, h } = r.size, i = r.cardInsets, v = this.v, g = GAP * this.u;
    if (w > v.w || h > v.h) return null;
    const y = clamp(top + i.top - h, v.y, maxY(v) - h);
    const x = clamp(mx - (w - i.left - i.right) / 2 - i.left, v.x, maxX(v) - w);
    switch (side) {
      case 'right': {
        const rx = maxX(k) + g - i.left;
        return maxX(v) - rx >= w ? { x: rx, y, w, h } : null;
      }
      case 'left': {
        const lx = k.x - g + i.right - w;
        return lx >= v.x ? { x: lx, y, w, h } : null;
      }
      case 'above': {
        const ay = maxY(k) + g - i.bottom;
        return maxY(v) - ay >= h ? { x, y: ay, w, h } : null;
      }
      case 'below': {
        const by = k.y - g + i.top - h;
        return by >= v.y ? { x, y: by, w, h } : null;
      }
      default:
        return null;
    }
  }
}

export type FollowState = 'settled' | 'moving' | 'glide' | 'frozen' | 'dragging' | 'docked';

export interface AnchorPayload {
  panel: PanelKind; state: FollowState; side: PanelSide; docked: DockReason | null; far: boolean;
  toHead: { dx: number; dy: number } | null; room: { width: number; height: number };
}

export function placementToCss(r: Rect, pixelsPerDip: number): Rect {
  return pixelsPerDip === 1 ? r : { x: r.x / pixelsPerDip, y: r.y / pixelsPerDip, w: r.w / pixelsPerDip, h: r.h / pixelsPerDip };
}

/** CSS px, y down. */
export function anchorPayload(kind: PanelKind, p: PanelPlacement, state: FollowState, head: Rect | null,
  screens: ScreenInfo[], pixelsPerDip: (screen: ScreenInfo) => number): AnchorPayload {
  const f = p.frame;
  const screen = screens.find((s) => boxContains(s.frame, { x: midX(f), y: midY(f) })) ?? screens[0];
  const k = screen ? pixelsPerDip(screen) : 1;
  const v = screen ? placementToCss(inset(screen.visibleFrame, EDGE * k), k) : null;
  const toHead = head ? { dx: Math.round((midX(head) - midX(f)) / k), dy: Math.round((midY(f) - midY(head)) / k) } : null;
  return { panel: kind, state, side: p.side, docked: p.docked, far: p.far, toHead,
    room: { width: v ? Math.round(v.w) : 0, height: v ? Math.round(v.h) : 0 } };
}
