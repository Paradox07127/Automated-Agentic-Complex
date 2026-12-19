// Where the desktop panels go so none covers her, for the panels this shell has: the bubble beside
// her head and the chip under it, her hover buttons (the dock) beside her chest, the command layer (the wheel) and the console
// under the menu bar button. Rects are in the placement space of placement.ts (y up, `screens[0]` the main one).
import { boxContains, type Point, type Rect, type ScreenInfo, union } from './placement.ts';

export type PanelKind = 'bubble' | 'chip' | 'dock' | 'cmd' | 'console';
export type CmdMode = 'ring' | 'input';
export type DockReason = 'hidden' | 'fullscreen' | 'offscreen' | 'stale' | 'noroom';
/** `split`, the dock's only: its frame spans her, one column of buttons at each end. */
export type PanelSide = 'left' | 'right' | 'above' | 'below' | 'corner' | 'menubar' | 'status' | 'mouse' | 'split';

/** Where a panel's visible card sits in its window: the transparent margin on each side. */
export interface CardInsets { left: number; right: number; top: number; bottom: number }

export const ZERO_INSETS: CardInsets = { left: 0, right: 0, top: 0, bottom: 0 };

/** Until the page reports its card: the pages' paddings (the `.root` padding for cmd and console). */
export function fallbackInsets(kind: PanelKind): CardInsets {
  // ChipRoot's `CHIP_PANEL`: its 48 × 238 status column centred in 708 × 246, the state row's, capsules' and tips' room either side.
  if (kind === 'chip') return { left: 330, right: 330, top: 0, bottom: 8 };
  if (kind === 'cmd' || kind === 'console') return { left: 16, right: 16, top: 16, bottom: 28 };
  return kind === 'bubble' ? { left: 16, right: 16, top: 22, bottom: 16 } : { left: 16, right: 16, top: 16, bottom: 16 };
}

/** The margins around `card`, a page rect with its origin top-left, in a page of `size`. */
export function insetsOf(card: Rect, size: { w: number; h: number }): CardInsets {
  return { left: card.x, right: size.w - (card.x + card.w), top: card.y, bottom: size.h - (card.y + card.h) };
}

/** The card in the window `frame`. */
export function cardIn(i: CardInsets, f: Rect): Rect {
  return { x: f.x + i.left, y: f.y + i.bottom, w: f.w - i.left - i.right, h: f.h - i.top - i.bottom };
}

/** The margin on the card's edge facing her while the panel is on her `side`. */
function near(i: CardInsets, side: PanelSide): number {
  return side === 'left' ? i.right : side === 'above' ? i.bottom : side === 'below' ? i.top : i.left;
}

/** Where the user dropped a panel beside her: its `gap` out from `side` of her keep-out, and `along` it from her head top
 *  (beside her the frame's bottom from her head top's y, above or below her its left from her head top's x). */
export interface UserOffset { side: PanelSide; gap: number; along: number }

/** The frame of `size` the offset `o` gives for the keep-out `k` and `head`. */
export function offsetFrame(o: UserOffset, size: { w: number; h: number }, k: Rect, head: Rect): Rect {
  const { w, h } = size;
  switch (o.side) {
    case 'left': return { x: k.x - o.gap - w, y: maxY(head) + o.along, w, h };
    case 'above': return { x: midX(head) + o.along, y: maxY(k) + o.gap, w, h };
    case 'below': return { x: midX(head) + o.along, y: k.y - o.gap - h, w, h };
    default: return { x: maxX(k) + o.gap, y: maxY(head) + o.along, w, h };
  }
}

/** The offset of the frame `f` the user dropped: the side of the keep-out `k` with the widest gap. */
export function userOffset(f: Rect, k: Rect, head: Rect): UserOffset {
  const gaps: [PanelSide, number][] = [['right', f.x - maxX(k)], ['left', k.x - maxX(f)], ['above', f.y - maxY(k)], ['below', k.y - maxY(f)]];
  const [side, gap] = gaps.reduce((a, b) => (b[1] > a[1] ? b : a));
  return { side, gap, along: side === 'left' || side === 'right' ? f.y - maxY(head) : f.x - midX(head) };
}

/** `mode` is cmd's only; `statusItem`, the menu bar button's frame, the console's only. `pin` is the top-left the user pinned
 *  the panel at: it then neither follows her nor takes `userOffset`. `pixelsPerCss` is placement units per CSS px on the
 *  panel's display, 1 when left out. */
export interface PanelRequest {
  kind: PanelKind; size: { w: number; h: number }; cardInsets: CardInsets; visible: boolean; mode?: CmdMode; statusItem?: Rect | null;
  userOffset?: UserOffset | null; pin?: { x: number; y: number } | null; pixelsPerCss?: number;
}

/** The side shown, the side waiting to replace it since `since`; the bubble's entry is the companion column's. `mode` is the
 *  cmd mode the sides belong to: a new mode starts without memory. */
export interface PanelMemory { side: PanelSide | null; candidate: PanelSide | null; since: number; hiddenAt: number | null; mode?: CmdMode }
export type LayoutMemory = Partial<Record<PanelKind, PanelMemory>>;

export interface LayoutInput {
  /** The static sharing panel, review target and measured annotations. Never override a user pin. */
  reserved?: readonly Rect[];
  /** Her settled box; null without an avatar. */
  body: Rect | null;
  /** Her head top as a rect of no size; null means the middle of `body`'s top edge. */
  head?: Rect | null;
  screen?: number | null;
  lastScreen?: number | null;
  screens: ScreenInfo[];
  docked?: DockReason | null;
  mouse?: { x: number; y: number };
  requests: PanelRequest[];
  memory?: LayoutMemory;
  /** Seconds. */
  now?: number;
  /** Her placement's scale; her face's width in the bubble's keep-out goes with it. */
  scale?: number;
  /** Her bust framing; null or left out, her full figure. */
  bust?: Bust | null;
  /** Her head capsule's disc the bubble and chip go by, its top their head; null or left out, they go by `head`. */
  face?: Rect | null;
  /** She walks: the bubble and chip keep the side they are on while it holds them. */
  holdSides?: boolean;
  /** A display's placement units per point, which the distances below in points are multiplied by; 1 when left out. */
  pixelsPerDip?: (screen: ScreenInfo) => number;
}

/** The bust framing: her face runs from `face[0]` to `face[1]` of her box's height from its bottom, as her pipeline report has it. */
export interface Bust { face: [number, number] }

export interface PanelPlacement { frame: Rect; side: PanelSide; docked: DockReason | null; far: boolean }

export const EDGE = 8;
export const GAP = 8;
/** The row of buttons a hovered bubble shows under its card, or over it when the bubble is above her: 8 px off the card and
 *  a 24 px button (HeadBubble `.acts`, Bubble `.act`). The chip keeps out of it as out of the card. */
export const ACTS_ROW = 32;
export const HYSTERESIS = 40;
export const FLIP_DELAY = 0.3;
export const SIDE_DELAY = 0.5;
export const SIDE_MEMORY = 600;
export const FAR_DISTANCE = 240;
export const KEEP_OUT_MARGIN = 8;
export const FACE_HALF_WIDTH = 60;
/** Her chest, as a share of her box's height from its bottom. */
export const CHEST = 0.57;
/** Her torso and her face on her box: from and to as shares of its height from its bottom, and `half` of it either side of
 *  her head top. The host reports neither box, and her box's width is loose, so these go by its height. */
export const TORSO = { from: 0.45, to: 0.86, half: 0.12 } as const;
export const FACE = { from: 0.84, to: 1, half: 0.06 } as const;
/** The wheel's page is this many CSS px a side (GameWheel's box). */
export const WHEEL_PANEL = 520;
/** The console card's top below the menu bar, as macOS hangs its menu bar panels; its foot above a taskbar at the bottom,
 *  where Windows 11 stands its tray flyouts. */
export const CONSOLE_DROP = 4;
export const CONSOLE_LIFT = 12;

const maxX = (r: Rect) => r.x + r.w;
const maxY = (r: Rect) => r.y + r.h;
const midX = (r: Rect) => r.x + r.w / 2;
const midY = (r: Rect) => r.y + r.h / 2;
export const inset = (r: Rect, d: number): Rect => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });

/** Rule 1: the body grown by `KEEP_OUT_MARGIN`; `unit` is the placement units per point. */
export function keepOut(body: Rect, unit = 1): Rect {
  return inset(body, -KEEP_OUT_MARGIN * unit);
}

/** Her `TORSO` and `FACE` on `body`, with her head top `head`. In a `bust` her face is the reported share and her torso runs from
 *  the box bottom up to it; their widths go by a full figure `tall` high, as high as her face's height makes it. */
export function torsoAndFace(body: Rect, head: Rect, bust: Bust | null = null): { torso: Rect; face: Rect } {
  const tall = bust ? (bust.face[1] - bust.face[0]) * body.h / (FACE.to - FACE.from) : body.h;
  const box = (from: number, to: number, half: number): Rect =>
    ({ x: midX(head) - half * tall, y: body.y + from * body.h, w: 2 * half * tall, h: (to - from) * body.h });
  return bust ? { torso: box(0, bust.face[0], TORSO.half), face: box(bust.face[0], bust.face[1], FACE.half) }
    : { torso: box(TORSO.from, TORSO.to, TORSO.half), face: box(FACE.from, FACE.to, FACE.half) };
}

/** `kind`'s keep-out: the bubble's and the chip's is her face, `FACE_HALF_WIDTH` × `scale` either side of her head top, or a
 *  bust's wider face, over the body's; with her head capsule's disc `face`, at least that disc grown by `KEEP_OUT_MARGIN`, from
 *  the body's bottom to the disc's top. The dock's is her torso and face grown by `KEEP_OUT_MARGIN`, so it may cover her arms,
 *  skirt and hair. */
export function keepOutOf(kind: PanelKind, body: Rect, head: Rect, scale: number, bust: Bust | null = null, face: Rect | null = null,
  unit = 1): Rect {
  const m = KEEP_OUT_MARGIN * unit;
  if (kind === 'dock') {
    const { torso: t, face: f } = torsoAndFace(body, head, bust);
    return inset(union(t, f), -m);
  }
  const k = keepOut(body, unit);
  if (kind !== 'bubble' && kind !== 'chip') return k;
  const a = Math.max(FACE_HALF_WIDTH * scale, bust ? torsoAndFace(body, head, bust).face.w / 2 : 0);
  if (!face) return { x: midX(head) - a, y: k.y, w: 2 * a, h: k.h };
  const fa = Math.max(a, face.w / 2 + m), y = Math.min(k.y, face.y - m);
  return { x: midX(face) - fa, y, w: 2 * fa, h: maxY(face) + m - y };
}

/** The top of `face`, as a rect of no size. */
export function headTop(face: Rect): Rect {
  return { x: midX(face), y: maxY(face), w: 0, h: 0 };
}

/** True when the two rects share a positive area; touching edges do not count. */
export function overlaps(a: Rect, b: Rect): boolean {
  return Math.min(maxX(a), maxX(b)) - Math.max(a.x, b.x) > 0.001 && Math.min(maxY(a), maxY(b)) - Math.max(a.y, b.y) > 0.001;
}

export function inside(f: Rect, v: Rect): boolean {
  return f.x >= v.x - 0.001 && maxX(f) <= maxX(v) + 0.001 && f.y >= v.y - 0.001 && maxY(f) <= maxY(v) + 0.001;
}

/** Rule 2: her head top's screen, else the tracker's, else the previous one, else the mouse's, else the first. */
export function layoutScreen(input: LayoutInput, head: Rect | null): ScreenInfo | null {
  const s = input.screens;
  if (head) {
    const hit = s.find((x) => boxContains(x.frame, { x: midX(head), y: midY(head) }));
    if (hit) return hit;
  }
  for (const id of [input.screen, input.lastScreen]) {
    const hit = id == null ? undefined : s.find((x) => x.id === id);
    if (hit) return hit;
  }
  const m = input.mouse ?? { x: 0, y: 0 };
  return s.find((x) => boxContains(x.frame, m)) ?? s[0] ?? null;
}

const KINDS: PanelKind[] = ['bubble', 'dock', 'chip', 'cmd', 'console'];

/** The wheel's panel, `size` a side, centred on `at` and moved inward onto the visible frame of the screen `at` is on, which
 *  has `unit` placement units a point. */
export function wheelFrame(at: Point, size: number, screens: ScreenInfo[], unit = 1): Rect {
  const s = screens.find((x) => boxContains(x.frame, at)) ?? screens[0];
  const v = s ? inset(s.visibleFrame, EDGE * unit) : { x: at.x - size / 2, y: at.y - size / 2, w: size, h: size };
  const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), Math.max(lo, hi));
  return { x: clamp(at.x - size / 2, v.x, maxX(v) - size), y: clamp(at.y - size / 2, v.y, maxY(v) - size), w: size, h: size };
}

/** A side and its frame with `slack` more room; null when it has not. */
interface Candidate { side: PanelSide; frame: (slack: number) => Rect | null }

export function place(input: LayoutInput): { placements: Partial<Record<PanelKind, PanelPlacement>>; memory: LayoutMemory } {
  const head = input.head ?? (input.body ? { x: midX(input.body), y: maxY(input.body), w: 0, h: 0 } : null);
  const memory: LayoutMemory = { ...input.memory };
  const screen = layoutScreen(input, head);
  if (!screen) return { placements: {}, memory };
  const now = input.now ?? 0;
  const column = memory.bubble;
  if (column) {
    if (!input.requests.some((r) => r.visible && (r.kind === 'bubble' || r.kind === 'chip'))) memory.bubble = { ...column, hiddenAt: column.hiddenAt ?? now };
    else if (column.hiddenAt !== null && now - column.hiddenAt >= SIDE_MEMORY) delete memory.bubble;
    else memory.bubble = { ...column, hiddenAt: null };
  }
  const pass = new Pass(input, head, screen, memory);
  for (const kind of KINDS) {
    const request = input.requests.find((r) => r.kind === kind);
    if (!request?.visible) {
      if (kind !== 'bubble' && kind !== 'dock') delete pass.memory[kind];
      continue;
    }
    pass.out[kind] = pass.place(request);
    if (kind === 'dock') pass.liftBubble();
  }
  return { placements: pass.out, memory: pass.memory };
}

class Pass {
  readonly input: LayoutInput;
  readonly head: Rect | null;
  memory: LayoutMemory;
  readonly screen: ScreenInfo;
  /** The screen's placement units per point. */
  readonly u: number;
  readonly v: Rect;
  readonly docked: DockReason | null;
  readonly out: Partial<Record<PanelKind, PanelPlacement>> = {};

  constructor(input: LayoutInput, head: Rect | null, screen: ScreenInfo, memory: LayoutMemory) {
    this.input = input;
    this.head = head;
    this.memory = memory;
    this.screen = screen;
    this.u = input.pixelsPerDip?.(screen) ?? 1;
    this.v = inset(screen.visibleFrame, EDGE * this.u);
    this.docked = input.docked ?? (input.body === null ? 'hidden' : null);
  }

  /** The bubble's and chip's head is their `face`'s top when the input has one. */
  headOf(kind: PanelKind): Rect | null {
    const face = this.input.face;
    return face && (kind === 'bubble' || kind === 'chip') ? headTop(face) : this.head;
  }

  private blocked(r: PanelRequest, frame: Rect) {
    return this.input.reserved?.some(area => overlaps(area, cardIn(r.cardInsets, frame))) === true;
  }

  place(r: PanelRequest): PanelPlacement {
    if (r.kind === 'console') return this.console(r);
    const head = this.headOf(r.kind), body = this.input.body;
    if (this.docked !== null || !head || !body) {
      if (r.kind === 'bubble') {
        if (this.memory.bubble) this.memory.bubble = { ...this.memory.bubble, candidate: null };
      } else delete this.memory[r.kind];
      return this.dockedPlacement(r, this.docked ?? 'hidden');
    }
    const face = r.kind === 'bubble' || r.kind === 'chip' ? this.input.face ?? null : null;
    const k = keepOutOf(r.kind, body, head, this.input.scale ?? 1, this.input.bust ?? null, face, this.u);
    if (r.pin) {
      const f = { x: r.pin.x, y: r.pin.y - r.size.h, w: r.size.w, h: r.size.h };
      return { frame: f, side: Pass.sideOf(cardIn(r.cardInsets, f), k), docked: null, far: true };
    }
    const dragged = r.userOffset ? this.dragged(r, r.userOffset, k, head) : null;
    if (dragged && !this.blocked(r, dragged)) {
      const side = Pass.sideOf(cardIn(r.cardInsets, dragged), k);
      this.memory[r.kind] = { side, candidate: null, since: 0, hiddenAt: null, ...(r.kind === 'cmd' ? { mode: r.mode ?? 'input' } : {}) };
      return this.placed(dragged, side, r);
    }
    if (r.kind === 'dock') return this.dock(r, k, body, head);
    if (r.kind === 'chip') return this.chip(r, k, head);
    if (r.kind === 'bubble') return this.column(r, k, (s) => {
      const candidate = this.beside(s, r.size, r.cardInsets, k, this.v, maxY(head), midX(head), 0);
      return candidate && !this.blocked(r, candidate) ? candidate : null;
    });
    const v = this.v;
    const roomier: PanelSide = maxX(v) - maxX(k) >= k.x - v.x ? 'right' : 'left';
    const beside = (s: PanelSide, top = maxY(head)): Candidate =>
      ({ side: s, frame: (slack) => this.beside(s, r.size, r.cardInsets, k, v, top, s === 'below' ? midX(body) : midX(head), slack) });
    const mode = r.mode ?? 'input';
    let candidates: Candidate[] = [beside('below'), beside(roomier), beside('above')];
    const others = [this.out.bubble?.frame, this.out.dock?.frame].filter((x): x is Rect => !!x);
    const clear = candidates.map((c): Candidate => ({ side: c.side, frame: (slack) => {
      const f = c.frame(slack);
      return f && others.some((o) => overlaps(f, o)) ? null : f;
    } }));
    if (clear.some((c) => c.frame(0) !== null)) candidates = clear;
    return this.choose(r, mode, candidates);
  }

  /** Rule 6: a side other than the current one must fit with `HYSTERESIS` to spare, and wins only after it has been wanted
   *  for `FLIP_DELAY`; a current side that no longer fits at all is left at once. */
  choose(r: PanelRequest, mode: CmdMode, candidates: Candidate[]): PanelPlacement {
    const now = this.input.now ?? 0;
    const remembered = this.memory[r.kind];
    let mem: PanelMemory = remembered && remembered.mode === mode ? remembered : { side: null, candidate: null, since: 0, hiddenAt: null, mode };
    const current = mem.side;
    let wanted: PanelPlacement | null = null;
    for (const c of candidates) {
      const f = c.frame(current === null || c.side === current ? 0 : HYSTERESIS * this.u);
      if (f) {
        wanted = this.placed(f, c.side, r);
        break;
      }
    }
    if (!wanted) {
      for (const c of candidates) {
        const f = c.frame(0);
        if (f) {
          wanted = this.placed(f, c.side, r);
          break;
        }
      }
    }
    const target = wanted ?? this.noRoom(r);
    let held: PanelPlacement | null = null;
    const c = current === null ? undefined : candidates.find((x) => x.side === current);
    if (c) {
      const f = c.frame(0);
      held = f && this.placed(f, current!, r);
    } else if (current === 'corner') held = this.noRoom(r);
    if (held && held.side !== target.side) {
      if (mem.candidate !== target.side) mem = { ...mem, candidate: target.side, since: now };
      if (now - mem.since < FLIP_DELAY) {
        this.memory[r.kind] = mem;
        return held;
      }
    }
    this.memory[r.kind] = { side: target.side, candidate: null, since: 0, hiddenAt: null, mode };
    return target;
  }

  /** Rule 6 for the companion column, the bubble and the chip beside her head: first the side with more room; then that side while it
   *  fits with `GAP` to spare. One that does not gives way to a side with `HYSTERESIS` more room once that side has been
   *  wanted for `SIDE_DELAY`, or at once when it cannot hold the panel at all. Above or below her only when neither does.
   *  The bubble's side fits only with room for the chip under it too; while she walks the side it is on holds. */
  column(r: PanelRequest, k: Rect, frame: (s: PanelSide) => Rect | null): PanelPlacement {
    const now = this.input.now ?? 0, v = this.v, gap = GAP * this.u;
    const reach = (s: PanelSide) => gap + r.size.w - near(r.cardInsets, s);
    const room: Record<string, number> = { left: k.x - v.x, right: maxX(v) - maxX(k) };
    const chip = r.kind === 'bubble' ? this.input.requests.find((x) => x.kind === 'chip' && x.visible && !x.pin && !x.userOffset) : undefined;
    const fits = (s: PanelSide) => room[s]! >= reach(s) + gap && (!chip || this.beside(s, chip.size, chip.cardInsets, k, v, 0, 0, 0) !== null);
    const roomier: PanelSide = room.right! >= room.left! ? 'right' : 'left';
    const other: PanelSide = roomier === 'left' ? 'right' : 'left';
    let mem: PanelMemory = this.memory.bubble ?? { side: null, candidate: null, since: 0, hiddenAt: null };
    let order: PanelSide[];
    const s = mem.side;
    const kept = this.input.holdSides && (s === 'left' || s === 'right') ? frame(s) : null;
    if (kept) {
      this.memory.bubble = { ...mem, candidate: null };
      return this.placed(kept, s!, r);
    }
    if (s === 'left' || s === 'right') {
      const o: PanelSide = s === 'left' ? 'right' : 'left';
      if (fits(s)) {
        mem = { ...mem, candidate: null };
      } else if (fits(o) && room[o]! >= room[s]! + HYSTERESIS * this.u && frame(o) !== null) {
        if (mem.candidate !== o) mem = { ...mem, candidate: o, since: now };
        const held = frame(s);
        if (now - mem.since < SIDE_DELAY && room[s]! >= reach(s) && held) {
          this.memory.bubble = mem;
          return this.placed(held, s, r);
        }
      } else {
        mem = { ...mem, candidate: null };
      }
      order = mem.candidate === o ? [o, s] : [s, o];
    } else if (s === null) {
      order = [...[roomier, other].filter(fits), roomier, other];
    } else {
      order = [...[roomier, other].filter(fits), s, roomier, other];
    }
    for (const side of [...order, 'above', 'below'] as PanelSide[]) {
      const f = frame(side);
      if (!f) continue;
      if (side !== mem.side) mem = { side, candidate: null, since: 0, hiddenAt: mem.hiddenAt };
      this.memory.bubble = mem;
      return this.placed(f, side, r);
    }
    this.memory.bubble = { side: 'corner', candidate: null, since: 0, hiddenAt: null };
    return this.noRoom(r);
  }

  /** The dock's card `GAP` out from her keep-out `k`, its middle at her torso's. `r.size` is one column's page: split, a
   *  column each side of her while both sides have its room, the frame spanning from the left one to the right one; else
   *  all in one column on the side that has the room, else above her. */
  dock(r: PanelRequest, k: Rect, body: Rect, head: Rect): PanelPlacement {
    const v = this.v, i = r.cardInsets;
    const top = midY(torsoAndFace(body, head, this.input.bust ?? null).torso) + (r.size.h - i.top - i.bottom) / 2;
    const at = (s: PanelSide) => this.beside(s, r.size, i, k, v, top, midX(body), 0);
    const left = at('left'), right = at('right');
    const side: PanelSide = left && right ? 'split' : left ? 'left' : right ? 'right' : 'above';
    const f = left && right ? { ...left, w: maxX(right) - left.x } : left ?? right ?? at('above');
    if (!f) return this.noRoom(r);
    this.memory.dock = { side, candidate: null, since: 0, hiddenAt: null };
    return this.placed(f, side, r);
  }

  /** The chip on the bubble's side of her with its card `GAP` under the bubble's hover row (`ACTS_ROW`), else above her head; with no bubble shown,
   *  beside her head on the column's side, else above her head. The dock is not avoided: the chip draws nothing while it is
   *  open, and one closing still shows. */
  chip(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const by = this.out.bubble, i = r.cardInsets;
    if (by && by.docked === null && (by.side === 'left' || by.side === 'right')) {
      const f = this.beside(by.side, r.size, i, k, this.v, maxY(head), midX(head), 0);
      const b = this.input.requests.find((x) => x.kind === 'bubble');
      const card = cardIn(b?.cardInsets ?? ZERO_INSETS, by.frame);
      const y = card.y - (ACTS_ROW + GAP) * (b?.pixelsPerCss ?? 1) + i.top - r.size.h;
      if (f && y >= this.v.y && !this.blocked(r, { ...f, y })) return this.placed({ ...f, y }, by.side, r);
      return this.above(r, k, head);
    }
    if (by && by.docked === null) return this.above(r, k, head);
    const p = this.column(r, k, (s) => {
      const candidate = this.beside(s, r.size, i, k, this.v, maxY(head), midX(head), 0);
      return candidate && !this.blocked(r, candidate) ? candidate : null;
    });
    return p.side === 'left' || p.side === 'right' ? p : this.above(r, k, head);
  }

  /** The chip's card `GAP` above her keep-out `k` and over a bubble above her, centred on her head, kept in the visible frame.
   *  One that the visible frame pushes onto her or the bubble goes below her, else to a corner. */
  above(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const { w, h } = r.size, v = this.v, i = r.cardInsets, by = this.out.bubble;
    const clamp = (n: number, lo: number, hi: number) => Math.max(Math.min(n, hi), lo);
    const b = this.input.requests.find((x) => x.kind === 'bubble');
    const bubbleCard = by && by.docked === null ? cardIn(b?.cardInsets ?? ZERO_INSETS, by.frame) : null;
    let y = maxY(k) + GAP * this.u - i.bottom;
    if (bubbleCard && by!.side === 'above') {
      y = Math.max(y, maxY(bubbleCard) + (ACTS_ROW + GAP) * (b?.pixelsPerCss ?? 1) - i.bottom);
    }
    const covers = (f: Rect) => this.blocked(r, f) || overlaps(cardIn(i, f), k) || (bubbleCard !== null && overlaps(cardIn(i, f), bubbleCard));
    const f = { x: clamp(midX(head) - (w - i.left - i.right) / 2 - i.left, v.x, maxX(v) - w), y: clamp(y, v.y, maxY(v) - h), w, h };
    if (!covers(f)) return this.placed(f, 'above', r);
    const under = this.beside('below', r.size, i, k, v, 0, midX(head), 0);
    return under && !covers(under) ? this.placed(under, 'below', r) : this.noRoom(r);
  }

  /** The card of a bubble beside her on the dock's side meeting the dock's (a split dock's column on its side) moves up to
   *  `GAP` above it, kept on screen; a pinned bubble stays. */
  liftBubble(): void {
    const b = this.out.bubble, d = this.out.dock;
    const r = this.input.requests.find((x) => x.kind === 'bubble'), dr = this.input.requests.find((x) => x.kind === 'dock');
    if (!b || (b.side !== 'left' && b.side !== 'right') || !d || d.docked !== null || (d.side !== b.side && d.side !== 'split')
      || !r || r.pin || !dr) return;
    let dock = cardIn(dr.cardInsets, d.frame);
    if (d.side === 'split') {
      const w = dr.size.w - dr.cardInsets.left - dr.cardInsets.right;
      dock = b.side === 'left' ? { ...dock, w } : { ...dock, x: maxX(dock) - w, w };
    }
    if (!overlaps(cardIn(r.cardInsets, b.frame), dock)) return;
    const y = Math.min(maxY(dock) + GAP * this.u - r.cardInsets.bottom, maxY(this.v) - b.frame.h);
    if (!this.blocked(r, { ...b.frame, y })) this.out.bubble = this.placed({ ...b.frame, y }, b.side, r);
    else this.out.bubble = this.noRoom(r);
  }

  /** Rule 7: the offset's frame kept on screen; null when its card lands in the keep-out, so the panel takes its default slot. */
  dragged(r: PanelRequest, o: UserOffset, k: Rect, head: Rect): Rect | null {
    const f = offsetFrame(o, r.size, k, head), v = this.v;
    const c = { ...f, x: Math.min(Math.max(f.x, v.x), maxX(v) - f.w), y: Math.min(Math.max(f.y, v.y), maxY(v) - f.h) };
    return inside(c, v) && !overlaps(cardIn(r.cardInsets, c), k) ? c : null;
  }

  /** The side of the keep-out `k` the card `f` stands on. */
  static sideOf(f: Rect, k: Rect): PanelSide {
    if (f.x >= maxX(k) - 0.001) return 'right';
    if (maxX(f) <= k.x + 0.001) return 'left';
    return f.y >= maxY(k) - 0.001 ? 'above' : 'below';
  }

  /** Rule 5: on the menu bar button's screen, the card hangs `CONSOLE_DROP` below the menu bar (stands `CONSOLE_LIFT` above
   *  a taskbar) with its right edge on the button's, kept on screen; it stays there even over her. */
  console(r: PanelRequest): PanelPlacement {
    this.memory.console = { side: 'status', candidate: null, since: 0, hiddenAt: null };
    return this.placed(this.consoleFrame(r), 'status', r);
  }

  consoleFrame(r: PanelRequest): Rect {
    const item = r.statusItem ?? null;
    const s = (item && this.input.screens.find((x) => boxContains(x.frame, { x: midX(item), y: midY(item) }))) || this.screen;
    const u = this.input.pixelsPerDip?.(s) ?? 1, v = inset(s.visibleFrame, EDGE * u);
    const { w, h } = r.size;
    const x = Math.max(Math.min(item ? maxX(item) : maxX(v), maxX(v)) - w, v.x);
    // A button in a taskbar at the bottom (Windows) has the card stand on the taskbar instead.
    if (item && midY(item) < midY(s.frame)) return { x, y: Math.max(maxY(item), s.visibleFrame.y) + CONSOLE_LIFT * u, w, h };
    return { x, y: (item ? item.y : maxY(s.visibleFrame)) - CONSOLE_DROP * u - h, w, h };
  }

  /** Rules 3–5 when docked: the bubble becomes the subtitle bar under the menu bar when she is hidden, fullscreen, offscreen
   *  or stale, and the chip goes there too, else either goes to a corner; the dock goes to a corner; the wheel and input
   *  open on the mouse's screen. */
  dockedPlacement(r: PanelRequest, reason: DockReason): PanelPlacement {
    const w = r.size.w, h = r.size.h, v = this.v;
    if ((r.kind === 'bubble' || r.kind === 'chip') && reason !== 'noroom') {
      return { frame: { x: midX(v) - w / 2, y: maxY(v) - h, w, h }, side: 'menubar', docked: reason, far: false };
    }
    if (r.kind === 'cmd') {
      const m = this.input.mouse ?? { x: 0, y: 0 };
      const s = (this.input.screens.find((x) => boxContains(x.frame, m)) ?? this.input.screens[0]!).visibleFrame;
      const y = (r.mode ?? 'input') === 'input' ? s.y + s.h * 0.25 : midY(s) - h / 2;
      return { frame: { x: midX(s) - w / 2, y, w, h }, side: 'mouse', docked: reason, far: false };
    }
    return { frame: this.corner(r.size), side: 'corner', docked: reason, far: false };
  }

  noRoom(r: PanelRequest): PanelPlacement {
    return { frame: this.corner(r.size), side: 'corner', docked: 'noroom', far: false };
  }

  /** Top-right, else top-left, else bottom-right: the first that keeps clear of her, of the bubble and dock placed so far, and
   *  of an open console. */
  corner(size: { w: number; h: number }): Rect {
    const { w, h } = size, v = this.v;
    const tr = { x: maxX(v) - w, y: maxY(v) - h, w, h }, tl = { x: v.x, y: maxY(v) - h, w, h }, br = { x: maxX(v) - w, y: v.y, w, h };
    const console = this.input.requests.find((x) => x.kind === 'console' && x.visible);
    const avoid = [this.input.body && keepOut(this.input.body, this.u), this.out.bubble?.frame, this.out.dock?.frame, console && this.consoleFrame(console)]
      .filter((x): x is Rect => !!x);
    if (this.input.reserved?.length) {
      const clear = [tr, tl, br, { ...br, x: v.x }].find(f =>
        !avoid.some(a => overlaps(f, a)) && !this.input.reserved!.some(a => overlaps(f, a)));
      if (clear) return clear;
    }
    return [tr, tl].find((f) => !avoid.some((a) => overlaps(f, a))) ?? br;
  }

  placed(f: Rect, side: PanelSide, r: PanelRequest): PanelPlacement {
    const head = this.headOf(r.kind);
    const far = head ? Pass.distance(midX(head), midY(head), cardIn(r.cardInsets, f)) > FAR_DISTANCE * this.u : false;
    return { frame: f, side, docked: null, far };
  }

  /** A frame of `size` whose card stands `GAP` out from one side of the keep-out `k`: beside it with the card's top at
   *  `top`, or above / below it with the card centred on `mx`; the free axis is clamped into `v`. Null unless the side has
   *  the frame's room plus `slack`. */
  beside(side: PanelSide, size: { w: number; h: number }, i: CardInsets, k: Rect, v: Rect, top: number, mx: number,
    slack: number): Rect | null {
    const { w, h } = size, g = GAP * this.u;
    if (w > v.w || h > v.h) return null;
    const y = Math.min(Math.max(top + i.top - h, v.y), maxY(v) - h);
    const x = Math.min(Math.max(mx - (w - i.left - i.right) / 2 - i.left, v.x), maxX(v) - w);
    switch (side) {
      case 'right': {
        const rx = maxX(k) + g - i.left;
        return maxX(v) - rx >= w + slack ? { x: rx, y, w, h } : null;
      }
      case 'left': {
        const lx = k.x - g + i.right - w;
        return lx - v.x >= slack ? { x: lx, y, w, h } : null;
      }
      case 'above': {
        const ay = maxY(k) + g - i.bottom;
        return maxY(v) - ay >= h + slack ? { x, y: ay, w, h } : null;
      }
      case 'below': {
        const by = k.y - g + i.top - h;
        return by - v.y >= slack ? { x, y: by, w, h } : null;
      }
      default:
        return null;
    }
  }

  static distance(px: number, py: number, f: Rect): number {
    const dx = Math.max(f.x - px, 0, px - maxX(f)), dy = Math.max(f.y - py, 0, py - maxY(f));
    return Math.sqrt(dx * dx + dy * dy);
  }
}

/** protocol.ts `AnchorState`. */
export type FollowState = 'settled' | 'moving' | 'glide' | 'frozen' | 'dragging' | 'docked';

/** protocol.ts `DesktopAnchor`. */
export interface AnchorPayload {
  panel: PanelKind; state: FollowState; side: PanelSide; docked: DockReason | null; far: boolean;
  toHead: { dx: number; dy: number } | null; room: { width: number; height: number };
}

/** Converts a placement-space rect to CSS px (`DIP`) given `pixelsPerDip` (placement units per CSS px). */
export function placementToCss(r: Rect, pixelsPerDip: number): Rect {
  return pixelsPerDip === 1 ? r : { x: r.x / pixelsPerDip, y: r.y / pixelsPerDip, w: r.w / pixelsPerDip, h: r.h / pixelsPerDip };
}

/** `toHead` runs from the panel's centre to her head in page pixels (CSS px), y down; `room` is the
 *  visible frame of the panel's screen less the layout's edge, in CSS px. */
export function anchorPayload(kind: PanelKind, p: PanelPlacement, state: FollowState, head: Rect | null,
  screens: ScreenInfo[], pixelsPerDip: (screen: ScreenInfo) => number = () => 1): AnchorPayload {
  const f = p.frame;
  const screen = screens.find((s) => boxContains(s.frame, { x: midX(f), y: midY(f) })) ?? screens[0];
  const k = screen ? pixelsPerDip(screen) : 1;
  const v = screen ? placementToCss(inset(screen.visibleFrame, EDGE * k), k) : null;
  const toHead = head ? { dx: Math.round((midX(head) - midX(f)) / k), dy: Math.round((midY(f) - midY(head)) / k) } : null;
  return { panel: kind, state, side: p.side, docked: p.docked, far: p.far, toHead,
    room: { width: v ? Math.round(v.w) : 0, height: v ? Math.round(v.h) : 0 } };
}
