// Rects are C3 global points unless marked CG (the helper's: y down from the main display's top left).
import type { HelperY } from './attention.ts';
import { type Box, boxContains, boxGrow, boxIntersection, boxUnion } from './c3.ts';
import type { C2a } from './c3.generated.ts';
import { finite, isObject } from './json.ts';
import { maxX, maxY, sameRect } from './placement.ts';

export type SurfaceWindow = NonNullable<C2a['surface']['window']>;
export type SurfaceUpdate = { track_id: string; state: 'tracking'; window: SurfaceWindow }
  | { track_id: string; state: 'gone'; reason: NonNullable<C2a['surface']['reason']> };

type Range = [number, number];
type Point = { x: number; y: number };

/** `bounds` are CG. */
export interface RawWindow { id: number; pid: number; layer: number; alpha: number; bounds: Box }

export interface SurfaceScreen { displayId: number; frame: Box; visible: Box; dock: Box | null }

export interface SurfaceInput {
  windows: RawWindow[];
  excludedPids: ReadonlySet<number>;
  screens: SurfaceScreen[];
  mainHeight: number;
  frontPid: number | null;
  helperY: HelperY;
}

interface UnderlayElement { role: string | null; subrole: string | null; frame: Box | null }

const sameRects = (a: readonly Box[] | null, b: readonly Box[] | null) =>
  a === b || (a !== null && b !== null && sameList(a, b, sameRect));
const flip = (b: Box, mainHeight: number, y: HelperY): Box => ({ x: b.x, y: y(b.y, b.h, mainHeight), w: b.w, h: b.h });

function helperRect(v: unknown): Box | null {
  if (!isObject(v) || ![v.x, v.y, v.width, v.height].every(finite)) return null;
  return { x: v.x as number, y: v.y as number, w: v.width as number, h: v.height as number };
}

export function readScreens(result: Record<string, unknown>, y: HelperY): { screens: SurfaceScreen[]; mainHeight: number } {
  const list = Array.isArray(result.screens) ? result.screens.filter(isObject) : [];
  const mainHeight = helperRect(list.find((s) => s.primary === true)?.frame)?.h ?? 0;
  const screens = list.flatMap((s) => {
    const frame = helperRect(s.frame), visible = helperRect(s.visible), dock = helperRect(s.dock);
    if (!finite(s.display_id) || frame === null || visible === null) return [];
    return [{ displayId: s.display_id, frame: flip(frame, mainHeight, y), visible: flip(visible, mainHeight, y), dock: dock && flip(dock, mainHeight, y) }];
  });
  return { screens, mainHeight };
}

export function readWindows(result: Record<string, unknown>): RawWindow[] {
  const list = Array.isArray(result.windows) ? result.windows.filter(isObject) : [];
  return list.flatMap((w) => {
    const bounds = helperRect(w.bounds);
    if (!Number.isInteger(w.window_id) || !Number.isInteger(w.pid) || bounds === null) return [];
    return [{ id: w.window_id as number, pid: w.pid as number, layer: finite(w.layer) ? w.layer : 0, alpha: finite(w.alpha) ? w.alpha : 1, bounds }];
  });
}

export function readHitChain(result: Record<string, unknown>, mainHeight: number, y: HelperY): UnderlayElement[] {
  const list = Array.isArray(result.chain) ? result.chain.filter(isObject) : [];
  return list.map((e) => {
    const frame = helperRect(e.frame);
    return { role: typeof e.role === 'string' ? e.role : null, subrole: typeof e.subrole === 'string' ? e.subrole : null,
      frame: frame && flip(frame, mainHeight, y) };
  });
}

/** Sizes in points. */
const SURFACE_LIMITS = { minSize: 80, minSegment: 40, maxWindows: 32, maxSegments: 8 } as const;

type Presence = { kind: 'listed'; window: SurfaceWindow } | { kind: 'notListed' } | { kind: 'closed' };

const clamp = (a: Range, b: Range): Range | null => {
  const lo = Math.max(a[0], b[0]), hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
};
function subtract(a: Range, cut: Range): Range[] {
  if (!(cut[0] < a[1] && cut[1] > a[0])) return [a];
  const out: Range[] = [];
  if (cut[0] > a[0]) out.push([a[0], cut[0]]);
  if (cut[1] < a[1]) out.push([cut[1], a[1]]);
  return out;
}
function merge(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && r[0] <= last[1]) out[out.length - 1] = [last[0], Math.max(last[1], r[1])];
    else out.push(r);
  }
  return out;
}

/** Windows keeps the helper's y pointing down. */
const keepsDown = (y: HelperY) => y(1, 0, 0) > y(0, 0, 0);

function surfaceEdges(f: Box, covers: Box[], screens: Box[], down: boolean): SurfaceWindow['edges'] {
  const lines: [SurfaceWindow['edges'][number]['side'], number, Range, boolean][] = [
    ['top', down ? f.y : maxY(f), [f.x, maxX(f)], true], ['left', f.x, [f.y, maxY(f)], false], ['right', maxX(f), [f.y, maxY(f)], false]];
  return lines.flatMap(([side, at, span, horizontal]) => {
    const across = (r: Box): Range | null => (horizontal ? (r.y <= at && at <= maxY(r) ? [r.x, maxX(r)] : null)
      : (r.x <= at && at <= maxX(r) ? [r.y, maxY(r)] : null));
    let free = screens.map(across).flatMap((r) => (r ? [clamp(r, span)] : [])).filter((r): r is Range => r !== null);
    for (const r of covers) {
      const cut = across(r);
      if (cut) free = free.flatMap((a) => subtract(a, cut));
    }
    const segments = merge(free).filter((s) => s[1] - s[0] >= SURFACE_LIMITS.minSegment)
      .sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, SURFACE_LIMITS.maxSegments).sort((a, b) => a[0] - b[0]);
    return segments.length === 0 ? [] : [{ side, segments }];
  });
}

function outsideVisible(frame: Box, visible: Box): Box[] {
  return [{ x: frame.x, y: maxY(visible), w: frame.w, h: maxY(frame) - maxY(visible) },
    { x: frame.x, y: frame.y, w: frame.w, h: visible.y - frame.y },
    { x: frame.x, y: frame.y, w: visible.x - frame.x, h: frame.h },
    { x: maxX(visible), y: frame.y, w: maxX(frame) - maxX(visible), h: frame.h }].filter((r) => r.w > 0 && r.h > 0);
}

/** Above every CG window number and HWND; agentd knows it (protocol/ids.json surfaces.dock_window_id). */
export const DOCK_WINDOW_ID = 2147483647;

/** Null when the Dock's middle is not in the band below the visible frame: auto-hidden, on a side or at the top. */
function dockSeat(s: SurfaceScreen, down: boolean): Box | null {
  const d = s.dock;
  if (d === null) return null;
  const band = down ? { y: maxY(s.visible), h: maxY(s.frame) - maxY(s.visible) } : { y: s.frame.y, h: s.visible.y - s.frame.y };
  const mid = d.y + d.h / 2;
  return band.h > 0 && band.y <= mid && mid <= band.y + band.h ? { x: d.x, y: band.y, w: d.w, h: band.h } : null;
}

export const sameList = <T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean = (x, y) => x === y): boolean =>
  a === b || (a.length === b.length && a.every((x, i) => same(x, b[i]!)));
const sameScreen = (a: SurfaceScreen, b: SurfaceScreen) =>
  a.displayId === b.displayId && sameRect(a.frame, b.frame) && sameRect(a.visible, b.visible) && sameRect(a.dock, b.dock);
const sameRaw = (a: RawWindow, b: RawWindow) =>
  a.id === b.id && a.pid === b.pid && a.layer === b.layer && a.alpha === b.alpha && sameRect(a.bounds, b.bounds);
const sameRead = (a: SurfaceInput, b: SurfaceInput) => a.mainHeight === b.mainHeight && a.helperY === b.helperY
  && a.excludedPids.size === b.excludedPids.size && [...a.excludedPids].every((p) => b.excludedPids.has(p))
  && sameList(a.screens, b.screens, sameScreen) && sameList(a.windows, b.windows, sameRaw);

export class DesktopSurfaces {
  private readonly generations = new Map<number, number>();
  private listed = new Set<number>();
  private onScreen = new Set<number>();
  private dockDisplay: number | null = null;
  private last: { input: SurfaceInput; seat: Box | null } | null = null;
  all: SurfaceWindow[] = [];
  changed = new Map<number, 'new' | 'raised' | 'moved'>();

  get windows(): SurfaceWindow[] {
    return this.all.slice(0, SURFACE_LIMITS.maxWindows);
  }

  update(input: SurfaceInput, body: Box | null = null): void {
    const down = keepsDown(input.helperY);
    const her = body && input.screens.find((s) => boxContains(s.frame, { x: body.x + body.w / 2, y: body.y + body.h / 2 }));
    const seat = her ? dockSeat(her, down) : null;
    // An equal read keeps `all` the same array, which callers compare by identity.
    if (this.last !== null && (seat && her ? her.displayId : null) === this.dockDisplay && sameRect(seat, this.last.seat)
      && sameRead(this.last.input, input)) {
      if (this.changed.size > 0) this.changed = new Map();
      return;
    }
    this.last = { input, seat };
    const before = new Map(this.all.map((w) => [w.window_id, w]));
    const kept: { raw: RawWindow; frame: Box; display: number }[] = [];
    for (const w of input.windows) {
      const frame = flip(w.bounds, input.mainHeight, input.helperY);
      if (w.layer !== 0 || !(w.alpha > 0) || input.excludedPids.has(w.pid)) continue;
      if (frame.w < SURFACE_LIMITS.minSize || frame.h < SURFACE_LIMITS.minSize) continue;
      const mid = { x: frame.x + frame.w / 2, y: frame.y + frame.h / 2 };
      const screen = input.screens.find((s) => boxContains(s.frame, mid)) ?? input.screens.find((s) => boxIntersection(s.frame, frame) !== null);
      if (!screen) continue;
      kept.push({ raw: w, frame, display: screen.displayId });
    }
    const ids = new Set(kept.map((k) => k.raw.id));
    if (seat) ids.add(DOCK_WINDOW_ID);
    // Another display's Dock or taskbar is another seat: the next generation.
    if (seat && her && this.dockDisplay !== her.displayId) this.listed.delete(DOCK_WINDOW_ID);
    this.dockDisplay = seat && her ? her.displayId : null;
    for (const id of ids) if (!this.listed.has(id)) this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.listed = ids;
    this.onScreen = new Set(input.windows.map((w) => w.id));
    const chrome = input.screens.flatMap((s) => outsideVisible(s.frame, s.visible));
    const frames = input.screens.map((s) => s.frame);
    const docks: SurfaceWindow[] = seat && her ? [{ window_id: DOCK_WINDOW_ID, generation: this.generations.get(DOCK_WINDOW_ID) ?? 1,
      display_id: her.displayId, frame: seat, order: 0, edges: surfaceEdges(seat, [], frames, down).filter((e) => e.side === 'top') }] : [];
    this.all = [...docks, ...kept.map((k, i) => ({
      window_id: k.raw.id, generation: this.generations.get(k.raw.id) ?? 1, display_id: k.display, frame: k.frame, order: docks.length + i,
      edges: surfaceEdges(k.frame, [...kept.slice(0, i).map((x) => x.frame), ...chrome], frames, down),
    }))];
    this.changed = new Map();
    for (const w of this.all) {
      const old = before.get(w.window_id);
      const change = !old || old.generation !== w.generation ? 'new' : w.order < old.order ? 'raised'
        : JSON.stringify(old.frame) !== JSON.stringify(w.frame) ? 'moved' : null;
      if (change) this.changed.set(w.window_id, change);
    }
  }

  presence(id: number): Presence {
    const w = this.all.find((x) => x.window_id === id);
    if (w) return { kind: 'listed', window: w };
    return this.onScreen.has(id) ? { kind: 'notListed' } : { kind: 'closed' };
  }
}

/** Seconds; `aboveMargin` in points. `seatInterval`: each 60 Hz tick, less the timer's whole-millisecond rounding. */
export const TRACKING = { snapshotInterval: 0.5, trackInterval: 1 / 30, seatInterval: 0.015, keepalive: 0.1, maxTracks: 4,
  requestsPerSecond: 10, aboveMargin: 40, maxAbove: 8 } as const;

export type SurfaceMessage = { kind: 'surfaces'; seq: number; windows: SurfaceWindow[] } | { kind: 'surface'; update: SurfaceUpdate };

const gone = (trackId: string, reason: NonNullable<C2a['surface']['reason']>): SurfaceMessage => ({ kind: 'surface', update: { track_id: trackId, state: 'gone', reason } });
const sameWindow = (a: SurfaceWindow, b: SurfaceWindow) => JSON.stringify(a) === JSON.stringify(b);

interface Track { id: string; windowId: number; generation: number; last: SurfaceWindow; sentAt: number; above: Box[] | null }

export class SurfaceTracking {
  private readonly surfaces: DesktopSurfaces;
  private tracks: Track[] = [];
  private pending: { id: string; windowId: number; generation: number | null }[] = [];
  private requestTimes: number[] = [];
  private seq = 0;
  private lastSnapshot: SurfaceWindow[] | null = null;
  private checkedAll: SurfaceWindow[] | null = null;
  private polledAt = -Infinity;
  private checkedAt = -Infinity;
  private refresh = true;
  private attachedId: string | null = null;
  private attachDue = false;

  constructor(surfaces: DesktopSurfaces) {
    this.surfaces = surfaces;
  }

  get attached(): string | null {
    return this.attachedId;
  }

  get interval(): number {
    return this.attachedId === null ? TRACKING.trackInterval : TRACKING.seatInterval;
  }

  get attachedAbove(): Box[] | null {
    return this.attachedId === null ? null : this.tracks.find((t) => t.id === this.attachedId)?.above ?? null;
  }

  attach(id: string | null): void {
    const known = id !== null && (this.tracks.some((t) => t.id === id) || this.pending.some((p) => p.id === id)) ? id : null;
    if (known === this.attachedId) return;
    this.attachedId = known;
    this.attachDue = true;
    for (const t of this.tracks) {
      if (t.above === null) continue;
      t.above = null;
      t.sentAt = -Infinity;
    }
  }

  refreshSoon(): void {
    this.refresh = true;
  }

  track(id: string, windowId: number, generation: number | null, now: number): SurfaceMessage[] {
    this.requestTimes = this.requestTimes.filter((t) => now - t < 1);
    if (this.requestTimes.length >= TRACKING.requestsPerSecond || this.tracks.length + this.pending.length >= TRACKING.maxTracks) {
      return [gone(id, 'too_many')];
    }
    this.requestTimes.push(now);
    this.pending.push({ id, windowId, generation });
    return [];
  }

  untrack(id: string): void {
    this.tracks = this.tracks.filter((t) => t.id !== id);
    this.pending = this.pending.filter((p) => p.id !== id);
    if (this.attachedId === id) this.attachedId = null;
  }

  tick(now: number, body: Box | null, read: () => SurfaceInput | null): SurfaceMessage[] {
    const polling = this.refresh || this.attachDue || this.pending.length > 0 || now - this.polledAt >= TRACKING.snapshotInterval
      || (this.tracks.length > 0 && (this.attachedId !== null || now - this.polledAt >= TRACKING.trackInterval));
    const out: SurfaceMessage[] = [];
    const input = polling ? read() : null;
    if (input !== null) {
      this.polledAt = now;
      if (this.refresh || now - this.checkedAt >= TRACKING.snapshotInterval) {
        this.checkedAt = now;
        if (this.surfaces.all !== this.checkedAll) {
          this.checkedAll = this.surfaces.all;
          const list = this.surfaces.windows;
          if (this.lastSnapshot === null || !sameList(list, this.lastSnapshot, sameWindow)) {
            this.lastSnapshot = list;
            out.push({ kind: 'surfaces', seq: this.seq, windows: list });
            this.seq += 1;
          }
        }
      }
      this.refresh = false;
      this.attachDue = false;
      for (const p of this.pending) {
        const at = this.surfaces.presence(p.windowId);
        if (at.kind === 'listed' && (p.generation === null || p.generation === at.window.generation)) {
          this.tracks.push({ id: p.id, windowId: p.windowId, generation: at.window.generation, last: at.window, sentAt: -Infinity, above: null });
        } else {
          out.push(gone(p.id, at.kind === 'listed' ? 'generation' : at.kind === 'notListed' ? 'not_listed' : 'closed'));
        }
      }
      this.pending = [];
    }
    const kept: Track[] = [];
    for (const t of this.tracks) {
      if (input !== null) {
        const at = this.surfaces.presence(t.windowId);
        if (at.kind === 'notListed') {
          out.push(gone(t.id, 'not_listed'));
          continue;
        }
        if (at.kind !== 'listed' || at.window.generation !== t.generation) {
          out.push(gone(t.id, 'closed'));
          continue;
        }
        if (at.window !== t.last && !sameWindow(at.window, t.last)) {
          t.last = at.window;
          t.sentAt = -Infinity;
        }
        if (t.id === this.attachedId) {
          const above = aboveRects(input, t.windowId, body);
          if (!sameRects(above, t.above)) {
            t.above = above;
            t.sentAt = -Infinity;
          }
        }
      }
      if (now - t.sentAt >= TRACKING.keepalive) {
        const window: SurfaceWindow = t.above === null ? { ...t.last } : { ...t.last, above: t.above };
        out.push({ kind: 'surface', update: { track_id: t.id, state: 'tracking', window } });
        t.sentAt = now;
      }
      kept.push(t);
    }
    const attached = this.attachedId;
    if (attached !== null && !kept.some((t) => t.id === attached) && !this.pending.some((p) => p.id === attached)) this.attachedId = null;
    this.tracks = kept;
    return out;
  }
}

function aboveRects(input: SurfaceInput, windowId: number, body: Box | null): Box[] {
  const at = input.windows.findIndex((w) => w.id === windowId);
  if (body === null || at < 0) return [];
  const reach = boxGrow(body, TRACKING.aboveMargin);
  const rects = input.windows.slice(0, at).filter((w) => w.layer === 0 && w.alpha > 0 && !input.excludedPids.has(w.pid))
    .map((w) => flip(w.bounds, input.mainHeight, input.helperY)).filter((r) => r.w > 0 && r.h > 0 && boxIntersection(r, reach) !== null);
  return fitOccluders(rects);
}

/** The display shader has `maxAbove` slots. */
export function fitOccluders(rects: Box[]): Box[] {
  while (rects.length > TRACKING.maxAbove) {
    let best = { i: 0, j: 1, cost: Infinity };
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!, b = rects[j]!, u = boxUnion(a, b);
        const cost = u.w * u.h - a.w * a.h - b.w * b.h;
        if (cost < best.cost) best = { i, j, cost };
      }
    }
    rects[best.i] = boxUnion(rects[best.i]!, rects[best.j]!);
    rects.splice(best.j, 1);
  }
  return rects;
}

const INTERACTIVE = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'AXButton', 'AXPopUpButton', 'AXMenuButton', 'AXCheckBox',
  'AXRadioButton', 'AXLink', 'AXSlider', 'AXIncrementor', 'AXDisclosureTriangle', 'AXMenuItem', 'AXMenuBarItem', 'AXColorWell',
  'AXDateTimeArea']);
const BOUNDARIES = new Set(['AXWindow', 'AXApplication', 'AXWebArea']);

export function firstInteractive(chain: UnderlayElement[]): UnderlayElement | null {
  for (const e of chain) {
    if (e.role !== null && BOUNDARIES.has(e.role)) return null;
    if (e.role !== null && INTERACTIVE.has(e.role) && e.frame !== null && e.frame.w > 0 && e.frame.h > 0) return e;
  }
  return null;
}

/** Seconds. */
const PASS_THROUGH = { probeInterval: 0.05, refreshAfter: 0.5, maxAge: 2, maxEntries: 8, refusedInterval: 60 } as const;

export class PassThroughCache {
  private entries: { frame: Box; probedAt: number }[] = [];
  private framesOf: { frame: Box; probedAt: number }[] | null = null;
  private frames: Box[] = [];
  private lastProbeAt = -Infinity;
  private refused = false;

  needsProbe(p: Point, now: number): boolean {
    if (now - this.lastProbeAt < (this.refused ? PASS_THROUGH.refusedInterval : PASS_THROUGH.probeInterval)) return false;
    // Entries are kept oldest first, so the last one under `p` is the newest.
    const entry = this.entries.findLast((e) => now - e.probedAt < PASS_THROUGH.maxAge && boxContains(e.frame, p));
    return entry === undefined || now - entry.probedAt >= PASS_THROUGH.refreshAfter;
  }

  record(p: Point, element: UnderlayElement | null, now: number, refused: boolean): void {
    this.lastProbeAt = now;
    this.refused = refused;
    this.entries = this.entries.filter((e) => !boxContains(e.frame, p));
    if (element?.frame == null) return;
    this.entries.push({ frame: element.frame, probedAt: now });
    if (this.entries.length > PASS_THROUGH.maxEntries) this.entries.splice(0, this.entries.length - PASS_THROUGH.maxEntries);
  }

  expire(now: number): void {
    const live = (e: { probedAt: number }) => now - e.probedAt < PASS_THROUGH.maxAge;
    if (!this.entries.every(live)) this.entries = this.entries.filter(live);
  }

  /** The same array until the entries change. */
  get rects(): Box[] {
    if (this.framesOf !== this.entries) {
      this.framesOf = this.entries;
      this.frames = this.entries.map((e) => e.frame);
    }
    return this.frames;
  }
}

export function nearCapsules(p: Point, bounds: Box | null, margin: number, near: number): boolean {
  return bounds !== null && boxContains(boxGrow(bounds, margin + near), p);
}
