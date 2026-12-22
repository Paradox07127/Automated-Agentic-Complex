// Desktop surfaces and pass-through: the platform helper's `screens.list`, `windows.list` and `ax.hit_chain` replies in,
// the `surfaces`, `surface`, `covered` and `pass_through` contents out. Rects are C3 global points (AppKit's, y up, unless a
// `HelperY` says otherwise) unless a field says CG (the helper's: main display's top-left origin, y down).
import type { HelperY } from './attention.ts';
import { type Box, boxContains, boxGrow, boxIntersection, boxUnion } from './c3.ts';
import type { C2a } from './c3.generated.ts';
import { finite, isObject } from './json.ts';
import { maxX, maxY, sameRect } from './placement.ts';

/** A 「桌面表面」 window item; `above` only on the attached track. */
export type SurfaceWindow = NonNullable<C2a['surface']['window']>;
export type SurfaceUpdate = { track_id: string; state: 'tracking'; window: SurfaceWindow }
  | { track_id: string; state: 'gone'; reason: NonNullable<C2a['surface']['reason']> };

type Range = [number, number];
type Point = { x: number; y: number };

/** One helper `window`; `bounds` in CG global points. */
export interface RawWindow { id: number; pid: number; layer: number; alpha: number; bounds: Box }

/** `frame` and `visible` (without the menu bar and the Dock) in global points; `dock`: the Dock or taskbar at the bottom of
 *  this display that does not auto-hide, null without one. */
export interface SurfaceScreen { displayId: number; frame: Box; visible: Box; dock: Box | null }

/** One read, windows front to back. */
export interface SurfaceInput {
  windows: RawWindow[];
  excludedPids: ReadonlySet<number>;
  screens: SurfaceScreen[];
  /** Height of the primary display, for the CG → global flip. */
  mainHeight: number;
  /** The front app's pid; null when unknown. */
  frontPid: number | null;
  /** The CG → global y (`helperYFor`). */
  helperY: HelperY;
}

/** `frame` in global points. */
interface UnderlayElement { role: string | null; subrole: string | null; frame: Box | null }

// CGRect's semantics: `boxContains` is half-open, `boxIntersection` needs overlap, a null rect is `null`.
const sameRects = (a: readonly Box[] | null, b: readonly Box[] | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((r, i) => sameRect(r, b[i]!)));
/** CG global bounds → global points. */
const flip = (b: Box, mainHeight: number, y: HelperY): Box => ({ x: b.x, y: y(b.y, b.h, mainHeight), w: b.w, h: b.h });

/** A C12 `rect` as a Box; null when it is not one. */
function helperRect(v: unknown): Box | null {
  if (!isObject(v) || ![v.x, v.y, v.width, v.height].every(finite)) return null;
  return { x: v.x as number, y: v.y as number, w: v.width as number, h: v.height as number };
}

/** Over `screens.list`: frames in global points, the primary display's height (0 without). */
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

/** Over `windows.list`: only id, pid, layer (0 when absent), alpha (1 when absent) and bounds. */
export function readWindows(result: Record<string, unknown>): RawWindow[] {
  const list = Array.isArray(result.windows) ? result.windows.filter(isObject) : [];
  return list.flatMap((w) => {
    const bounds = helperRect(w.bounds);
    if (!Number.isInteger(w.window_id) || !Number.isInteger(w.pid) || bounds === null) return [];
    return [{ id: w.window_id as number, pid: w.pid as number, layer: finite(w.layer) ? w.layer : 0, alpha: finite(w.alpha) ? w.alpha : 1, bounds }];
  });
}

/** Over `ax.hit_chain`: the hit element and its ancestors, frames in global points. */
export function readHitChain(result: Record<string, unknown>, mainHeight: number, y: HelperY): UnderlayElement[] {
  const list = Array.isArray(result.chain) ? result.chain.filter(isObject) : [];
  return list.map((e) => {
    const frame = helperRect(e.frame);
    return { role: typeof e.role === 'string' ? e.role : null, subrole: typeof e.subrole === 'string' ? e.subrole : null,
      frame: frame && flip(frame, mainHeight, y) };
  });
}

/** Window size limits in points. */
const SURFACE_LIMITS = { minSize: 80, minSegment: 40, maxWindows: 32, maxSegments: 8 } as const;

export type Presence = { kind: 'listed'; window: SurfaceWindow } | { kind: 'notListed' } | { kind: 'closed' };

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

/** Whether `y` leaves the helper's y pointing down (Windows) instead of flipping it up (AppKit's). */
const keepsDown = (y: HelperY) => y(1, 0, 0) > y(0, 0, 0);

/** The uncovered parts of the top, left and right edges of `f`; `down`: global y points down, so the top line is `f.y`. */
function surfaceEdges(f: Box, covers: Box[], screens: Box[], down = false): SurfaceWindow['edges'] {
  const lines: [SurfaceWindow['edges'][number]['side'], number, Range, boolean][] = [
    ['top', down ? f.y : maxY(f), [f.x, maxX(f)], true], ['left', f.x, [f.y, maxY(f)], false], ['right', maxX(f), [f.y, maxY(f)], false]];
  return lines.flatMap(([side, at, span, horizontal]) => {
    // The parts of the line on some display, minus every rect in front that reaches the line.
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

/** The strips of `frame` outside `visible` (menu bar and Dock). */
function outsideVisible(frame: Box, visible: Box): Box[] {
  return [{ x: frame.x, y: maxY(visible), w: frame.w, h: maxY(frame) - maxY(visible) },
    { x: frame.x, y: frame.y, w: frame.w, h: visible.y - frame.y },
    { x: frame.x, y: frame.y, w: visible.x - frame.x, h: frame.h },
    { x: maxX(visible), y: frame.y, w: maxX(frame) - maxX(visible), h: frame.h }].filter((r) => r.w > 0 && r.h > 0);
}

/** The Dock or taskbar seat's `window_id`: above every CG window number and HWND the helper lists; agentd's director
 *  (protocol/ids.json surfaces.dock_window_id) knows it. */
export const DOCK_WINDOW_ID = 2147483647;

/** The band below `s`'s visible frame that its Dock or taskbar stands in, as wide as the Dock (a macOS Dock as its tiles, a
 *  taskbar mostly the display); null unless the Dock's middle is in that band: auto-hidden it keeps no band (or a sliver), on
 *  a side or at the top none at the bottom. `down`: global y points down. */
function dockSeat(s: SurfaceScreen, down: boolean): Box | null {
  const d = s.dock;
  if (d === null) return null;
  const band = down ? { y: maxY(s.visible), h: maxY(s.frame) - maxY(s.visible) } : { y: s.frame.y, h: s.visible.y - s.frame.y };
  const mid = d.y + d.h / 2;
  return band.h > 0 && band.y <= mid && mid <= band.y + band.h ? { x: d.x, y: band.y, w: d.w, h: band.h } : null;
}

const sameList = <T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean) =>
  a === b || (a.length === b.length && a.every((x, i) => same(x, b[i]!)));
const sameScreen = (a: SurfaceScreen, b: SurfaceScreen) =>
  a.displayId === b.displayId && sameRect(a.frame, b.frame) && sameRect(a.visible, b.visible) && sameRect(a.dock, b.dock);
const sameRaw = (a: RawWindow, b: RawWindow) =>
  a.id === b.id && a.pid === b.pid && a.layer === b.layer && a.alpha === b.alpha && sameRect(a.bounds, b.bounds);
/** Everything of a read `DesktopSurfaces.update` uses. */
const sameRead = (a: SurfaceInput, b: SurfaceInput) => a.mainHeight === b.mainHeight && a.helperY === b.helperY
  && a.excludedPids.size === b.excludedPids.size && [...a.excludedPids].every((p) => b.excludedPids.has(p))
  && sameList(a.screens, b.screens, sameScreen) && sameList(a.windows, b.windows, sameRaw);

/** Which windows are listed, their generations and uncovered edges. */
export class DesktopSurfaces {
  private readonly generations = new Map<number, number>();
  private listed = new Set<number>();
  private onScreen = new Set<number>();
  /** The display of the listed Dock or taskbar seat; null while none is listed. */
  private dockDisplay: number | null = null;
  private last: { input: SurfaceInput; seat: Box | null } | null = null;
  /** Every listed window, front to back; `windows` is the part a `surfaces` snapshot carries. */
  all: SurfaceWindow[] = [];
  /** By window id, how each listed window differs from the previous update; unchanged ones are absent. */
  changed = new Map<number, 'new' | 'raised' | 'moved'>();

  get windows(): SurfaceWindow[] {
    return this.all.slice(0, SURFACE_LIMITS.maxWindows);
  }

  /** A window id that left the list and comes back gets the next generation. `body`: her body frame; the Dock or taskbar of
   *  the display her body's middle is on, where it is a seat (`dockSeat`), comes first, in front of every window. */
  update(input: SurfaceInput, body: Box | null = null): void {
    const down = keepsDown(input.helperY);
    const her = body && input.screens.find((s) => boxContains(s.frame, { x: body.x + body.w / 2, y: body.y + body.h / 2 }));
    const seat = her ? dockSeat(her, down) : null;
    // A read equal to the last one with the same seat leaves every window as it is: `all` keeps its identity.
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

  /** Where `id` stands after the last update; tracking is not bound by the snapshot's 32 windows. */
  presence(id: number): Presence {
    const w = this.all.find((x) => x.window_id === id);
    if (w) return { kind: 'listed', window: w };
    return this.onScreen.has(id) ? { kind: 'notListed' } : { kind: 'closed' };
  }
}

/** Tracking intervals in seconds. `aboveMargin` is in points. `seatInterval`: while a track is attached (she sits on its
 *  window), every 60 Hz link tick, less the timer's whole-millisecond rounding. */
export const TRACKING = { snapshotInterval: 0.5, trackInterval: 1 / 30, seatInterval: 0.015, keepalive: 0.1, maxTracks: 4,
  requestsPerSecond: 10, aboveMargin: 40, maxAbove: 8 } as const;

/** One line SurfaceTracking hands out. */
export type SurfaceMessage = { kind: 'surfaces'; seq: number; windows: SurfaceWindow[] } | { kind: 'surface'; update: SurfaceUpdate };

const gone = (trackId: string, reason: NonNullable<C2a['surface']['reason']>): SurfaceMessage => ({ kind: 'surface', update: { track_id: trackId, state: 'gone', reason } });
const sameWindow = (a: SurfaceWindow, b: SurfaceWindow) => JSON.stringify(a) === JSON.stringify(b);

interface Track { id: string; windowId: number; generation: number; last: SurfaceWindow; sentAt: number; above: Box[] | null }

/** `seq` resets on reconnect. Poll times are in seconds. `surfaces` are the connection's: its owner updates them on
 *  each read, so the snapshot and every other user of them share window ids and generations. */
export class SurfaceTracking {
  private readonly surfaces: DesktopSurfaces;
  private tracks: Track[] = [];
  private pending: { id: string; windowId: number; generation: number | null }[] = [];
  private requestTimes: number[] = [];
  private seq = 0;
  private lastSnapshot: SurfaceWindow[] | null = null;
  /** The surfaces' `all` at the last check: while it is the same array the snapshot is too. */
  private checkedAll: SurfaceWindow[] | null = null;
  private polledAt = -Infinity;
  private checkedAt = -Infinity;
  private refresh = true;
  private attachedId: string | null = null;
  private attachDue = false;

  constructor(surfaces: DesktopSurfaces) {
    this.surfaces = surfaces;
  }

  /** The attached `track_id`, tracked or still pending. */
  get attached(): string | null {
    return this.attachedId;
  }

  /** How often the owner reads for the tracks: `seatInterval` while one is attached, else `trackInterval`. */
  get interval(): number {
    return this.attachedId === null ? TRACKING.trackInterval : TRACKING.seatInterval;
  }

  /** The `above` of the attached track's latest `surface`; null while nothing is attached. */
  get attachedAbove(): Box[] | null {
    return this.attachedId === null ? null : this.tracks.find((t) => t.id === this.attachedId)?.above ?? null;
  }

  /** `attach`; an id that is not tracked or pending counts as null. Goes out on the next tick. */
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

  /** The front app, the Space or the displays changed: poll and check the snapshot on the next tick. */
  refreshSoon(): void {
    this.refresh = true;
  }

  /** `track_surface`; answered on the next tick, or at once with `gone` `too_many`. */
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

  /** Every link tick, after the owner updated the surfaces with any new read; `read` returns that read, null while a
   *  requested read is pending. `body` is her body frame, null without one. */
  tick(now: number, body: Box | null, read: () => SurfaceInput | null): SurfaceMessage[] {
    const polling = this.refresh || this.attachDue || this.pending.length > 0 || now - this.polledAt >= TRACKING.snapshotInterval
      // Attached, every tick: the owner's read then goes out on the tick it lands.
      || (this.tracks.length > 0 && (this.attachedId !== null || now - this.polledAt >= TRACKING.trackInterval));
    const out: SurfaceMessage[] = [];
    let input: SurfaceInput | null = null;
    const fresh = polling ? read() : null;
    if (fresh !== null) {
      input = fresh;
      this.polledAt = now;
      if (this.refresh || now - this.checkedAt >= TRACKING.snapshotInterval) {
        this.checkedAt = now;
        if (this.surfaces.all !== this.checkedAll) {
          this.checkedAll = this.surfaces.all;
          const list = this.surfaces.windows;
          if (this.lastSnapshot === null || list.length !== this.lastSnapshot.length || list.some((w, i) => !sameWindow(w, this.lastSnapshot![i]!))) {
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

/** The windows in front of `windowId` in the same read, layer 0, alpha > 0, not
 *  excluded, within `aboveMargin` of `body`, front to back; past `maxAbove`, the pair whose bounding box adds the least
 *  area becomes that box, at the front one's place. */
function aboveRects(input: SurfaceInput, windowId: number, body: Box | null): Box[] {
  const at = input.windows.findIndex((w) => w.id === windowId);
  if (body === null || at < 0) return [];
  const reach = boxGrow(body, TRACKING.aboveMargin);
  const rects = input.windows.slice(0, at).filter((w) => w.layer === 0 && w.alpha > 0 && !input.excludedPids.has(w.pid))
    .map((w) => flip(w.bounds, input.mainHeight, input.helperY)).filter((r) => r.w > 0 && r.h > 0 && boxIntersection(r, reach) !== null);
  return fitOccluders(rects);
}

/** Fit the display shader's slots while retaining coverage of all foreground windows. */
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

/** Seconds. `moved`: the points a frame side of the covering window moves to send it again. */
export const COVER = { enterFraction: 0.15, leaveFraction: 0.05, dwell: 0.3, moved: 16 } as const;

/** Whether the front app's window covers her, from window list reads and her body frame. */
export class CoverState {
  covered = false;
  fraction = 0;
  /** The covering window while covered; null when the front app has none. */
  frame: Box | null = null;
  private since: number | null = null;

  /** One window list read; `body` is her body frame. */
  update(input: SurfaceInput, body: Box, now: number): 'entered' | 'left' | null {
    const window = coveringWindow(input);
    const overlap = window && boxIntersection(window, body);
    const area = body.w * body.h;
    this.fraction = overlap === null || area <= 0 ? 0 : overlap.w * overlap.h / area;
    if (this.covered) this.frame = window;
    if (!(this.covered ? this.fraction < COVER.leaveFraction : this.fraction >= COVER.enterFraction)) {
      this.since = null;
      return null;
    }
    const start = this.since ?? now;
    this.since = start;
    if (now - start < COVER.dwell) return null;
    this.since = null;
    this.covered = !this.covered;
    this.frame = this.covered ? window : null;
    return this.covered ? 'entered' : 'left';
  }

  /** Dragged, hidden, attached, or the screen locked or asleep: nothing is judged, and a cover ends at once. */
  pause(): 'left' | null {
    this.since = null;
    if (!this.covered) return null;
    this.covered = false;
    this.frame = null;
    return 'left';
  }
}

/** The front app's frontmost layer 0 window; null when the front app is unknown, is
 *  excluded, or has none. */
function coveringWindow(input: SurfaceInput): Box | null {
  const pid = input.frontPid;
  if (pid === null || input.excludedPids.has(pid)) return null;
  const w = input.windows.find((x) => x.pid === pid && x.layer === 0);
  return w ? flip(w.bounds, input.mainHeight, input.helperY) : null;
}

const INTERACTIVE = new Set(['AXTextField', 'AXTextArea', 'AXComboBox', 'AXButton', 'AXPopUpButton', 'AXMenuButton', 'AXCheckBox',
  'AXRadioButton', 'AXLink', 'AXSlider', 'AXIncrementor', 'AXDisclosureTriangle', 'AXMenuItem', 'AXMenuBarItem', 'AXColorWell',
  'AXDateTimeArea']);
const BOUNDARIES = new Set(['AXWindow', 'AXApplication', 'AXWebArea']);

/** `chain` is the hit element, then its ancestors. */
export function firstInteractive(chain: UnderlayElement[]): UnderlayElement | null {
  for (const e of chain) {
    if (e.role !== null && BOUNDARIES.has(e.role)) return null;
    if (e.role !== null && INTERACTIVE.has(e.role) && e.frame !== null && e.frame.w > 0 && e.frame.h > 0) return e;
  }
  return null;
}

/** Seconds. */
const PASS_THROUGH = { probeInterval: 0.05, refreshAfter: 0.5, maxAge: 2, maxEntries: 8, refusedInterval: 60 } as const;

/** Cached frames of the user's controls under her body, each with the time it was last probed. */
export class PassThroughCache {
  private entries: { frame: Box; probedAt: number }[] = [];
  private framesOf: { frame: Box; probedAt: number }[] | null = null;
  private frames: Box[] = [];
  private lastProbeAt = -Infinity;
  private refused = false;

  contains(p: Point, now: number): boolean {
    return this.entries.some((e) => now - e.probedAt < PASS_THROUGH.maxAge && boxContains(e.frame, p));
  }

  needsProbe(p: Point, now: number): boolean {
    if (now - this.lastProbeAt < (this.refused ? PASS_THROUGH.refusedInterval : PASS_THROUGH.probeInterval)) return false;
    // Entries are kept oldest first, so the last one under `p` is the newest.
    const entry = this.entries.findLast((e) => now - e.probedAt < PASS_THROUGH.maxAge && boxContains(e.frame, p));
    return entry === undefined || now - entry.probedAt >= PASS_THROUGH.refreshAfter;
  }

  /** `element` is the interactive element at `p`, or null when there is none; `refused` when the helper lacks the grant,
   *  which spaces probes `refusedInterval` apart until one answers. */
  record(p: Point, element: UnderlayElement | null, now: number, refused = false): void {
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

  /** The same array until `record` or `expire` changes the entries. */
  get rects(): Box[] {
    if (this.framesOf !== this.entries) {
      this.framesOf = this.entries;
      this.frames = this.entries.map((e) => e.frame);
    }
    return this.frames;
  }
}

/** The cursor is near her capsules, in the capsules' space. */
export function nearCapsules(p: Point, bounds: Box | null, margin: number, near: number): boolean {
  return bounds !== null && boxContains(boxGrow(bounds, margin + near), p);
}
