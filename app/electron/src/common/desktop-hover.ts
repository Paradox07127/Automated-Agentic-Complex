import { maxX, maxY, type Point, type Rect } from './placement.ts';

/** Seconds. */
const CAPSULE_FRESH = 0.5;

export function avatarHovered(s: { hit: boolean; age: number | null; hidden: boolean; dragging: boolean; clickThroughAll: boolean;
  switching: boolean; buttonsDown: boolean; lastCursorHit: boolean }): boolean {
  return s.hit && s.age !== null && s.age <= CAPSULE_FRESH && !s.hidden && !s.dragging && !s.clickThroughAll && !s.switching
    && (!s.buttonsDown || s.lastCursorHit);
}

/** Seconds. */
const HOVER_DWELL = 0.30;
const HOVER_GRACE = 0.60;
/** Points, as are the distances below; the 12 between the two is the hysteresis. */
export const ENTER_GROW = 12;
export const KEEP_GROW = 24;
const DOCK_PAD = 3;
const AIM_BUFFER = 4;
/** Seconds. */
const AIM_REST = 0.30;
const CORRIDOR_OVERLAP = 8;

type DockPhase = 'idle' | 'arming' | 'open' | 'leaving';

export interface DockState {
  phase: DockPhase;
  since: number;
  exit: Point | null;
  last: Point | null;
  movedAt: number;
  aimEnded: boolean;
}

export const DOCK_IDLE: DockState = { phase: 'idle', since: 0, exit: null, last: null, movedAt: 0, aimEnded: false };

interface DockSample {
  p: Point;
  enter: boolean;
  keep: boolean;
  body: Rect | null;
  dock: Rect | null;
  blocked: boolean;
  held: boolean;
  unit: number;
}

export const dockOpen = (s: DockState): boolean => s.phase === 'open' || s.phase === 'leaving';

const within = (p: Point, r: Rect, pad = 0) => p.x >= r.x - pad && p.x <= maxX(r) + pad && p.y >= r.y - pad && p.y <= maxY(r) + pad;

function sideOf(body: Rect, dock: Rect, unit: number): 'left' | 'right' | 'above' {
  if (dock.x >= maxX(body) - CORRIDOR_OVERLAP * unit) return 'right';
  if (maxX(dock) <= body.x + CORRIDOR_OVERLAP * unit) return 'left';
  return 'above';
}

function dockCorridor(body: Rect, dock: Rect, unit: number): Rect {
  const o = CORRIDOR_OVERLAP * unit;
  switch (sideOf(body, dock, unit)) {
    case 'right': return { x: maxX(body) - o, y: dock.y, w: dock.x - maxX(body) + o, h: dock.h };
    case 'left': return { x: maxX(dock), y: dock.y, w: body.x + o - maxX(dock), h: dock.h };
    default: return { x: dock.x, y: maxY(body) - o, w: dock.w, h: dock.y - maxY(body) + o };
  }
}

function aimTriangle(exit: Point, body: Rect, dock: Rect, unit: number): [Point, Point, Point] {
  const b = AIM_BUFFER * unit;
  switch (sideOf(body, dock, unit)) {
    case 'right': return [exit, { x: dock.x, y: dock.y - b }, { x: dock.x, y: maxY(dock) + b }];
    case 'left': return [exit, { x: maxX(dock), y: dock.y - b }, { x: maxX(dock), y: maxY(dock) + b }];
    default: return [exit, { x: dock.x - b, y: dock.y }, { x: maxX(dock) + b, y: dock.y }];
  }
}

function inTriangle(p: Point, [a, b, c]: [Point, Point, Point]): boolean {
  const s = (p1: Point, p2: Point, p3: Point) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = s(p, a, b), d2 = s(p, b, c), d3 = s(p, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

export function dockStep(s: DockState, x: DockSample, now: number): DockState {
  const moved = !s.last || s.last.x !== x.p.x || s.last.y !== x.p.y;
  const base = { ...s, last: x.p, movedAt: moved ? now : s.movedAt };
  // The end of a block (a drag let go) arms as a move does.
  if (x.blocked) return { ...DOCK_IDLE, last: x.p, movedAt: now };
  switch (s.phase) {
    case 'idle':
      // Only a pointer that moved arms: her stance changing under a still pointer opens nothing.
      return x.enter && now - base.movedAt < HOVER_DWELL ? { ...base, phase: 'arming', since: now } : base;
    case 'arming':
      if (!x.keep) return { ...base, phase: 'idle' };
      return now - s.since >= HOVER_DWELL ? { ...base, phase: 'open', exit: x.p, aimEnded: false } : base;
    default: {
      if (x.keep) return { ...base, phase: 'open', exit: x.p, aimEnded: false };
      const { body, dock } = x, u = x.unit;
      const near = !!dock && (within(x.p, dock, DOCK_PAD * u) || (!!body && within(x.p, dockCorridor(body, dock, u))));
      const inAim = !s.aimEnded && !!dock && !!body && !!s.exit && inTriangle(x.p, aimTriangle(s.exit, body, dock, u));
      const aimEnded = s.aimEnded || (inAim && !near && now - base.movedAt >= AIM_REST);
      const inside = x.held || near || (inAim && !aimEnded);
      if (inside) return { ...base, phase: 'open', aimEnded };
      if (s.phase === 'open') return { ...base, phase: 'leaving', since: now, aimEnded };
      return now - s.since >= HOVER_GRACE ? { ...DOCK_IDLE, last: x.p, movedAt: base.movedAt } : { ...base, aimEnded };
    }
  }
}
