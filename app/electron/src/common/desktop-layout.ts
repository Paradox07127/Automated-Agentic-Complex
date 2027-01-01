import { CHIP_COLUMN, CHIP_PANEL, CONSOLE_LIFT, type DockReason, type PanelSide } from '../../../../protocol/ui-bridge/desktop.mts';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import { boxContains, boxGrow, boxUnion } from './c3.ts';
import { maxX, maxY, midX, midY, type Point, type Rect, type ScreenInfo } from './placement.ts';

export type PanelKind = 'bubble' | 'chip' | 'dock' | 'mood' | 'cmd' | 'console';

/** Whether a panel goes by her face; the others go by her box. */
export const byFace = (kind: PanelKind): boolean => kind === 'bubble' || kind === 'chip' || kind === 'mood';

export interface CardInsets { left: number; right: number; top: number; bottom: number }

/** Until the page reports its card: the pages' CSS paddings. */
export function fallbackInsets(kind: PanelKind): CardInsets {
  if (kind === 'chip') {
    const side = (CHIP_PANEL.width - CHIP_COLUMN.width) / 2;
    return { left: side, right: side, top: 4, bottom: CHIP_PANEL.height - CHIP_COLUMN.height - 4 };
  }
  if (kind === 'mood') return { left: 0, right: 0, top: 0, bottom: 0 };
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
  /** What the user can click in it. */
  clicks: readonly CardInsets[];
  /** While the pointer or the keyboard holds it: where it stays, unless its size changed, and its side. */
  stays: Rect | null; side: PanelSide | null;
}

/** The side the bubble and chip share, and since when neither is shown. */
export interface SideMemory { side: PanelSide; hiddenAt: number | null }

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
  /** Her head capsule's disc, which the bubble, the chip and the mood bubble go by. */
  face: Rect | null;
  holdSides: boolean;
  pixelsPerDip: (screen: ScreenInfo) => number;
}

/** Shares of her box's height from its bottom; null until her renderer has measured them. */
export interface Bust { face: [number, number] | null }

export interface PanelPlacement { frame: Rect; side: PanelSide; docked: DockReason | null }

export const EDGE = 8;
export const GAP = 8;
/** CSS px: Talk `.acts` is 8 off the card, Bubble `.act` 24 high. */
const ACTS_ROW = 32;
const SIDE_MEMORY = 600;
const KEEP_OUT_MARGIN = 8;
/** Points: how far the bubble goes off its spot beside her for what is reserved. */
const BUBBLE_SLIDE = 240;
const FACE_HALF_WIDTH = 60;
/** Share of her box's height from its bottom. */
export const CHEST = 0.57;
/** Shares of her box's height, `from` and `to` from its bottom, `half` either side of her head top. */
const TORSO = { from: 0.45, to: 0.86, half: 0.12 } as const;
const FACE = { from: 0.84, to: 1, half: 0.06 } as const;
/** As macOS hangs its menu bar panels. */
const CONSOLE_DROP = 4;

export const inset = (r: Rect, d: number): Rect => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });

function torsoAndFace(body: Rect, head: Rect, bust: Bust | null): { torso: Rect; face: Rect } {
  const f = bust?.face, tall = f ? (f[1] - f[0]) * body.h / (FACE.to - FACE.from) : body.h;
  const box = (from: number, to: number, half: number): Rect =>
    ({ x: midX(head) - half * tall, y: body.y + from * body.h, w: 2 * half * tall, h: (to - from) * body.h });
  return f ? { torso: box(0, f[0], TORSO.half), face: box(f[0], f[1], FACE.half) }
    : { torso: box(TORSO.from, TORSO.to, TORSO.half), face: box(FACE.from, FACE.to, FACE.half) };
}

export function keepOutOf(kind: PanelKind, body: Rect, head: Rect, scale: number, bust: Bust | null, face: Rect | null,
  unit: number): Rect {
  const m = KEEP_OUT_MARGIN * unit;
  if (kind === 'dock') {
    const { torso: t, face: f } = torsoAndFace(body, head, bust);
    return boxGrow(boxUnion(t, f), m);
  }
  const k = boxGrow(body, m);
  if (!byFace(kind)) return k;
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

const KINDS: PanelKind[] = ['bubble', 'dock', 'chip', 'mood', 'cmd', 'console'];

export function wheelFrame(at: Point, size: number, screens: ScreenInfo[], unit: number): Rect {
  const s = screens.find((x) => boxContains(x.frame, at)) ?? screens[0];
  const v = s ? inset(s.visibleFrame, EDGE * unit) : { x: at.x - size / 2, y: at.y - size / 2, w: size, h: size };
  return { x: clamp(at.x - size / 2, v.x, maxX(v) - size), y: clamp(at.y - size / 2, v.y, maxY(v) - size), w: size, h: size };
}

/** No placement for a requested dock: it would lie on what the user can click in the bubble. */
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
    pass.out[kind] = kind === 'chip' ? pass.clear(request, pass.place(request)) : pass.place(request);
    if (kind === 'dock') pass.clearBubble(request);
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
    return byFace(kind) ? this.input.face : null;
  }

  private headOf(kind: PanelKind): Rect | null {
    const face = this.faceOf(kind);
    return face ? headTop(face) : this.input.head;
  }

  private blocked(r: PanelRequest, frame: Rect): boolean {
    return this.input.reserved.some((area) => overlaps(area, cardIn(r.cardInsets, frame)));
  }

  place(r: PanelRequest): PanelPlacement {
    if (r.kind === 'console') return this.placed(this.consoleFrame(r), 'status');
    const { body, docked, scale, bust } = this.input, head = this.headOf(r.kind);
    if (docked !== null || !head || !body) return this.dockedPlacement(r, docked ?? 'hidden');
    if (r.kind === 'mood') return this.mood(r, head);
    const k = keepOutOf(r.kind, body, head, scale, bust, this.faceOf(r.kind), this.u);
    if (r.pin) {
      const f = { x: r.pin.x, y: r.pin.y - r.size.h, w: r.size.w, h: r.size.h };
      return { frame: f, side: Pass.sideOf(cardIn(r.cardInsets, f), k), docked: null };
    }
    const dragged = r.userOffset && this.dragged(r, r.userOffset, k, head);
    if (dragged && !this.blocked(r, dragged)) {
      const side = Pass.sideOf(cardIn(r.cardInsets, dragged), k);
      if (r.kind === 'bubble') this.memory = { side, hiddenAt: null };
      return this.placed(dragged, side);
    }
    if (r.kind === 'dock') return this.dock(r, k, body, head);
    return r.kind === 'chip' ? this.chip(r, k, head) : this.column(r, k, head);
  }

  /** The side it was on while it fits there, else the other, the one with more room first without one; the bubble leaves a side
   *  without room for the status column too, unless the sides are held. Then above her or below. The bubble never leaves her for
   *  what is reserved: it goes a little way off it, or lies on it. */
  column(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const v = this.v, hiddenAt = this.memory?.hiddenAt ?? null, kept = this.memory?.side;
    const chip = r.kind === 'bubble' ? this.input.requests.find((x) => x.kind === 'chip' && !x.pin && !x.userOffset) : undefined;
    const sideways = kept === 'left' || kept === 'right';
    const first: PanelSide = sideways ? kept : maxX(v) - maxX(k) >= k.x - v.x ? 'right' : 'left';
    const sides: PanelSide[] = [first, first === 'left' ? 'right' : 'left'];
    const both = !chip || (sideways && this.input.holdSides) ? sides : sides.filter((s) => this.beside(s, chip, this.wholeOf(k), 0, 0) !== null);
    for (const side of [...both, ...(kept ? [kept] : []), ...sides, 'above', 'below'] as PanelSide[]) {
      const f = this.beside(side, r, k, maxY(head), midX(head));
      if (!f || this.blocked(r, f)) continue;
      this.memory = { side, hiddenAt };
      return this.placed(f, side);
    }
    if (r.kind === 'bubble') {
      for (const side of [...sides, 'above', 'below'] as PanelSide[]) {
        const f = this.beside(side, r, k, maxY(head), midX(head));
        if (!f) continue;
        const to = this.nearest(r, f, this.input.reserved, k);
        this.memory = { side, hiddenAt };
        return this.placed(to && Math.hypot(to.x - f.x, to.y - f.y) <= BUBBLE_SLIDE * this.u ? to : f, side);
      }
    }
    this.memory = { side: 'corner', hiddenAt };
    return r.kind === 'bubble' ? this.close(r, k, maxY(head)) : this.noRoom(r);
  }

  /** She fills the screen: clear of `k` as near it as there is room, else over it. */
  private close(r: PanelRequest, k: Rect, top: number): PanelPlacement {
    const { w, h } = r.size, i = r.cardInsets, v = this.v, g = GAP * this.u;
    const x = maxX(v) - maxX(k) >= k.x - v.x ? maxX(k) + g - i.left : k.x - g + i.right - w;
    const from = { x: clamp(x, v.x, Math.max(v.x, maxX(v) - w)), y: clamp(top + i.top - h, Math.min(v.y, maxY(v) - h), maxY(v) - h), w, h };
    const f = this.nearest(r, from, [], k) ?? from;
    return this.placed(f, Pass.sideOf(cardIn(i, f), k));
  }

  /** The spot nearest `from` where `r`'s card is on screen and `GAP` clear of `taken` and of the keep-out `k`. */
  private nearest(r: PanelRequest, from: Rect, taken: readonly Rect[], k: Rect): Rect | null {
    const i = r.cardInsets, card = cardIn(i, from), around = [...taken, k].map((t) => boxGrow(t, GAP * this.u - 0.001));
    const xs = [card.x, ...around.flatMap((t) => [t.x - card.w, maxX(t)])], ys = [card.y, ...around.flatMap((t) => [t.y - card.h, maxY(t)])];
    const far = (f: Rect) => Math.hypot(f.x - from.x, f.y - from.y);
    return xs.flatMap((x) => ys.map((y) => ({ ...from, x: from.x + x - card.x, y: from.y + y - card.y })))
      .filter((f) => inside(f, this.v) && !around.some((t) => overlaps(t, cardIn(i, f)))).sort((a, b) => far(a) - far(b))[0] ?? null;
  }

  /** `r.size` is one column's page: split, a column each side of her, the frame spanning both. */
  dock(r: PanelRequest, k: Rect, body: Rect, head: Rect): PanelPlacement {
    const i = r.cardInsets;
    const top = midY(torsoAndFace(body, head, this.input.bust).torso) + (r.size.h - i.top - i.bottom) / 2;
    const at = (s: PanelSide) => this.beside(s, r, k, top, midX(body));
    const left = at('left'), right = at('right');
    const side: PanelSide = left && right ? 'split' : left ? 'left' : right ? 'right' : 'above';
    const f = left && right ? { ...left, w: maxX(right) - left.x } : left ?? right ?? at('above');
    return f ? this.placed(f, side) : this.close(r, k, top);
  }

  /** `k` as wide as all of her: a card below her face would lie on her arms and body else. Her body comes along with her face. */
  private wholeOf(k: Rect): Rect {
    const { body, head, face } = this.input;
    const b = boxGrow(body!, KEEP_OUT_MARGIN * this.u);
    return boxUnion(k, { ...k, x: b.x + (face ? midX(face) - midX(head!) : 0), w: b.w });
  }

  /** Under the bubble's hover row beside all of her, or beside her head without one. With her hover buttons in the way over the
   *  bubble, or over the buttons. Else above her. Off the ground, as on a window she sits on, the spot under the bubble can lie far below her:
   *  there her other side comes first, by her head, and above her comes before a spot below her feet. */
  chip(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const by = this.out.bubble;
    if (!by || by.docked !== null) {
      const p = this.column(r, k, head), f = this.overDock(r, p.frame, p.side);
      return (p.side === 'left' || p.side === 'right') && this.overDock(r, f, p.side) === f && !this.blocked(r, f)
        ? this.placed(f, p.side) : this.above(r, k, head);
    }
    if (by.side === 'left' || by.side === 'right') {
      const f = this.beside(by.side, r, this.wholeOf(k), maxY(head), midX(head)), b = this.request('bubble')!;
      const y = cardIn(b.cardInsets, by.frame).y - (ACTS_ROW + GAP) * b.pixelsPerCss + r.cardInsets.top - r.size.h;
      const i = r.cardInsets, feet = this.input.body!.y;
      if (feet - this.v.y > r.size.h - i.top - i.bottom + GAP * this.u) {
        const side = by.side === 'left' ? 'right' : 'left', at = this.beside(side, r, k, maxY(head), midX(head)), other = at && this.overDock(r, at, side);
        if (other && this.overDock(r, other, side) === other && !this.blocked(r, other)) return this.placed(other, side);
        const up = y + i.bottom < feet ? this.above(r, k, head) : null;
        if (up?.side === 'above') return up;
      }
      if (f && y >= this.v.y && !this.blocked(r, { ...f, y }) && this.overDock(r, { ...f, y }, by.side).y === y) return this.placed({ ...f, y }, by.side);
      const over = maxY(cardIn(b.cardInsets, by.frame)) + GAP * this.u - r.cardInsets.bottom;
      if (f && this.out.dock && over + r.size.h <= maxY(this.v) && !this.blocked(r, { ...f, y: over })) return this.placed({ ...f, y: over }, by.side);
    }
    return this.above(r, k, head);
  }

  /** The chip gives way to every other panel, also from where the user put it: to the nearest spot clear of them, of her face and
   *  of what is reserved; without a place of its own, to the one nearest her head. */
  clear(r: PanelRequest, p: PanelPlacement): PanelPlacement {
    if (p.docked !== null && p.docked !== 'noroom') return p;
    const { bubble, dock } = this.out, b = this.request('bubble'), d = this.request('dock'), i = r.cardInsets, taken = [...this.input.reserved];
    if (b && bubble) {
      const card = cardIn(b.cardInsets, b.stays ?? bubble.frame), row = ACTS_ROW * b.pixelsPerCss;
      taken.push({ ...card, y: card.y - row, h: card.h + row });
    }
    if (d && dock) taken.push(...this.columns(d, dock).map((c) => cardIn(d.cardInsets, c.frame)));
    const head = this.headOf('chip')!, from = p.docked ? { ...p.frame, x: midX(head) - r.size.w / 2, y: maxY(head) + i.top - r.size.h } : p.frame;
    const card = cardIn(i, from);
    if (!p.docked && !taken.some((t) => overlaps(t, card))) return p;
    const k = keepOutOf('chip', this.input.body!, head, this.input.scale, this.input.bust, this.input.face, this.u);
    const spot = this.nearest(r, from, taken, k);
    return spot ? this.placed(spot, Pass.sideOf(cardIn(i, spot), k)) : this.noRoom(r);
  }

  above(r: PanelRequest, k: Rect, head: Rect): PanelPlacement {
    const { w, h } = r.size, v = this.v, i = r.cardInsets, by = this.out.bubble, b = this.request('bubble');
    const bubbleCard = b && by?.docked === null ? cardIn(b.cardInsets, by.frame) : null;
    let y = maxY(k) + GAP * this.u - i.bottom;
    if (bubbleCard && by!.side === 'above') y = Math.max(y, maxY(bubbleCard) + (ACTS_ROW + GAP) * b!.pixelsPerCss - i.bottom);
    const covers = (f: Rect) => this.blocked(r, f) || overlaps(cardIn(i, f), k) || (bubbleCard !== null && overlaps(cardIn(i, f), bubbleCard));
    const f = { x: clamp(midX(head) - (w - i.left - i.right) / 2 - i.left, v.x, maxX(v) - w), y: clamp(y, v.y, maxY(v) - h), w, h };
    if (!covers(f)) return this.placed(f, 'above');
    const under = this.beside('below', r, k, 0, midX(head));
    return under && !covers(under) ? this.placed(under, 'below') : this.noRoom(r);
  }

  /** On her head top, never moved aside: its tail points at her. */
  mood(r: PanelRequest, head: Rect): PanelPlacement {
    const { w, h } = r.size, f = { x: midX(head) - w / 2, y: maxY(head), w, h };
    const covers = (['bubble', 'chip', 'dock'] as const).some((kind) => {
      const by = this.out[kind];
      return by?.docked === null && overlaps(f, cardIn(this.request(kind)!.cardInsets, by.frame));
    });
    return covers || !inside(f, this.v) || this.blocked(r, f) ? this.noRoom(r) : this.placed(f, 'above');
  }

  /** `f` moved up over the dock's column on `side` when its card meets it. */
  overDock(r: PanelRequest, f: Rect, side: PanelSide): Rect {
    const d = this.out.dock, dr = this.request('dock');
    if (!d || !dr || d.docked !== null || (side !== 'left' && side !== 'right') || (d.side !== side && d.side !== 'split')) return f;
    const dock = cardIn(dr.cardInsets, this.columns(dr, d).find((c) => c.side === side)!.frame);
    if (!overlaps(cardIn(r.cardInsets, f), dock)) return f;
    return { ...f, y: Math.min(maxY(dock) + GAP * this.u - r.cardInsets.bottom, maxY(this.v) - f.h) };
  }

  /** The page's frame at each of the dock's columns. */
  private columns(r: PanelRequest, { side, frame }: PanelPlacement): { side: PanelSide; frame: Rect }[] {
    const { w } = r.size;
    return side === 'split' ? [{ side: 'left', frame: { ...frame, w } }, { side: 'right', frame: { ...frame, x: maxX(frame) - w, w } }] : [{ side, frame }];
  }

  /** The bubble goes up over the dock `r`; where that is not enough, the dock takes the column clear of it, or none. Held, it stays on
   *  its side when fewer rows would clear both: a pressed row that changes columns loses its release. */
  clearBubble(r: PanelRequest): void {
    const b = this.request('bubble'), by = this.out.bubble, dock = this.out.dock!;
    if (!b || !by || dock.docked !== null) return;
    const columns = this.columns(r, dock), on = columns.find((c) => c.side === r.side);
    if (on) this.out.dock = this.placed(on.frame, on.side);
    this.liftBubble();
    const clears = (c: { frame: Rect }, bubble: Rect) => !b.clicks.some((k) => overlaps(cardIn(k, bubble), cardIn(r.cardInsets, c.frame)));
    if ((on ? [on] : columns).every((c) => clears(c, b.stays ?? this.out.bubble!.frame))) return;
    this.out.bubble = by;
    const free = columns.find((c) => clears(c, b.stays ?? by.frame));
    if (free) this.out.dock = this.placed(free.frame, free.side);
    else delete this.out.dock;
  }

  liftBubble(): void {
    const b = this.out.bubble, r = this.request('bubble');
    if (!b || !r || r.pin) return;
    const f = this.overDock(r, b.frame, b.side);
    if (f !== b.frame && !this.blocked(r, f)) this.out.bubble = this.placed(f, b.side);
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
      return { frame: { x: midX(v) - w / 2, y: maxY(v) - h, w, h }, side: 'menubar', docked: reason };
    }
    if (r.kind === 'cmd') {
      const s = (this.input.screens.find((x) => boxContains(x.frame, this.input.mouse)) ?? this.input.screens[0]!).visibleFrame;
      return { frame: { x: midX(s) - w / 2, y: midY(s) - h / 2, w, h }, side: 'mouse', docked: reason };
    }
    return { frame: this.corner(r.size), side: 'corner', docked: reason };
  }

  noRoom(r: PanelRequest): PanelPlacement {
    return { frame: this.corner(r.size), side: 'corner', docked: 'noroom' };
  }

  corner(size: { w: number; h: number }): Rect {
    const { w, h } = size, v = this.v, { body, reserved } = this.input;
    const tr = { x: maxX(v) - w, y: maxY(v) - h, w, h }, tl = { x: v.x, y: maxY(v) - h, w, h }, br = { x: maxX(v) - w, y: v.y, w, h };
    const console = this.request('console');
    const avoid = [body && boxGrow(body, KEEP_OUT_MARGIN * this.u), this.out.bubble?.frame, this.out.dock?.frame, console && this.consoleFrame(console)]
      .filter((x): x is Rect => !!x);
    const free = (f: Rect, areas: readonly Rect[]) => !areas.some((a) => overlaps(f, a));
    const clear = reserved.length > 0 ? [tr, tl, br, { ...br, x: v.x }].find((f) => free(f, avoid) && free(f, reserved)) : undefined;
    return clear ?? [tr, tl].find((f) => free(f, avoid)) ?? br;
  }

  placed(f: Rect, side: PanelSide): PanelPlacement {
    return { frame: f, side, docked: null };
  }

  /** `r`'s card `GAP` out from `side` of the keep-out `k`: beside it with its top at `top`, above or below it centred on `mx`,
   *  the free axis clamped into the visible frame; further out where she is off the screen; null without the room. */
  beside(side: PanelSide, r: PanelRequest, k: Rect, top: number, mx: number): Rect | null {
    const { w, h } = r.size, i = r.cardInsets, v = this.v, g = GAP * this.u;
    if (w > v.w || h > v.h) return null;
    const y = clamp(top + i.top - h, v.y, maxY(v) - h);
    const x = clamp(mx - (w - i.left - i.right) / 2 - i.left, v.x, maxX(v) - w);
    switch (side) {
      case 'right': {
        const rx = Math.max(maxX(k) + g - i.left, v.x);
        return maxX(v) - rx >= w ? { x: rx, y, w, h } : null;
      }
      case 'left': {
        const lx = Math.min(k.x - g + i.right, maxX(v)) - w;
        return lx >= v.x ? { x: lx, y, w, h } : null;
      }
      case 'above': {
        const ay = Math.max(maxY(k) + g - i.bottom, v.y);
        return maxY(v) - ay >= h ? { x, y: ay, w, h } : null;
      }
      case 'below': {
        const by = Math.min(k.y - g + i.top, maxY(v)) - h;
        return by >= v.y ? { x, y: by, w, h } : null;
      }
      default:
        return null;
    }
  }
}

export type FollowState = 'settled' | 'moving' | 'glide' | 'frozen' | 'dragging' | 'docked';

export interface AnchorPayload {
  panel: PanelKind; state: FollowState; side: PanelSide; docked: DockReason | null;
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
  return { panel: kind, state, side: p.side, docked: p.docked, toHead,
    room: { width: v ? Math.round(v.w) : 0, height: v ? Math.round(v.h) : 0 } };
}
