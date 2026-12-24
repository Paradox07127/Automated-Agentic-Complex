import { UNHEARD } from './c3.ts';
import { contains, maxX, maxY, midX, midY, offset, type Rect, sameRect, type ScreenInfo } from './placement.ts';

export interface AnchorInput {
  body: Rect | null;
  /** When her renderer was last heard with `body` in place. */
  bodyAt: number | null;
  hidden: boolean;
  frontFullscreen: boolean;
  dragging: boolean;
  now: number;
  screens: ScreenInfo[];
  placement: Rect | null;
  figure: string | null;
  visual: Rect | null;
  head?: Rect | null;
}

export type DockPhase = 'hidden' | 'fullscreen' | 'offscreen' | 'stale';
type AnchorPhase = 'settled' | 'moving' | 'dragging' | { docked: DockPhase };

interface AnchorSnapshot {
  phase: AnchorPhase;
  body: Rect | null;
  settledBody: Rect | null;
  head: Rect | null;
  screen: ScreenInfo | null;
  lastScreen: ScreenInfo | null;
  liveHead: Rect | null;
  stalled: boolean;
}

interface Extents { lo: number; hi: number; top: number }
type Posture = 'standing' | 'seated' | 'lying';

const SETTLE = 0.3;
/** Points, as are `FOLLOW_STEP` and `walkStep`'s floor; the times are seconds. */
const DEAD_ZONE = 1.5;
const SWAY_SETTLE = 1;
const FOLLOW_STEP = 24;
const STALE = 3;
const STALE_DOCK = 10;
const DRAG_GRACE = 0.15;
const COLUMN_SAMPLES = 15;
const HALF_WIDTH = { min: 60, max: 800 };
const VISUAL_PADDING = 24;
const LOW_TOP = 0.7;
const POSTURE_HOLD = 0.5;

/** The render is 540 × 780 points at `scale` 1, bottom-centred on her feet. */
export function placementBox(x: number, y: number, scale: number): Rect {
  return { x: x - 270 * scale, y, w: 540 * scale, h: 780 * scale };
}

function column(p: Rect, extents: Extents[]): Rect {
  if (extents.length === 0) return p;
  const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
  const s = p.w / 540;
  const lo = -Math.min(Math.max(-median(extents.map((e) => e.lo)), HALF_WIDTH.min), HALF_WIDTH.max);
  const hi = Math.min(Math.max(median(extents.map((e) => e.hi)), HALF_WIDTH.min), HALF_WIDTH.max);
  return { x: midX(p) + lo * s, y: p.y, w: (hi - lo) * s, h: median(extents.map((e) => e.top)) * s };
}

function walkStep(height: number, unit: number): number { return Math.max(12 * unit, 0.03 * height); }

export function shift(a: Rect, b: Rect): number {
  return Math.max(Math.abs(a.x - b.x), Math.abs(maxX(a) - maxX(b)), Math.abs(a.y - b.y), Math.abs(maxY(a) - maxY(b)));
}

function rootDelta(a: Rect, b: Rect): { dx: number; dy: number } {
  const shared = (d0: number, d1: number) => (d0 * d1 > 0 ? (d0 > 0 ? Math.min(d0, d1) : Math.max(d0, d1)) : 0);
  return { dx: shared(a.x - b.x, maxX(a) - maxX(b)), dy: shared(a.y - b.y, maxY(a) - maxY(b)) };
}

function rootShift(a: Rect, b: Rect): number {
  const d = rootDelta(a, b);
  return Math.max(Math.abs(d.dx), Math.abs(d.dy));
}

export class AnchorTracker {
  private motion: 'settled' | 'moving' | 'dragging' = 'settled';
  private body: Rect | null = null;
  private settled: Rect | null = null;
  private walkFrom: Rect | null = null;
  private lastFreshAt: number | null = null;
  private stillCenter = { x: 0, y: 0 };
  private stillSince = 0;
  private swayCenter = { x: 0, y: 0 };
  private swaySince = 0;
  private dragEndedAt: number | null = null;
  private placement: Rect | null = null;
  private box: Rect | null = null;
  private boxBody: Rect | null = null;
  private grounded: { box: Rect; body: Rect } | null = null;
  private headDX = 0;
  private lastScreenId: number | null = null;
  private samples: Partial<Record<Posture, Extents[]>> = {};
  private visualSamples: Partial<Record<Posture, Extents[]>> = {};
  private wantsSample = false;
  private figure: string | null | undefined = undefined;
  private posture: Posture = 'standing';
  private nextPosture: { posture: Posture; since: number } | null = null;
  private liveHead: Rect | null = null;
  private readonly pixelsPerDip: (screen: ScreenInfo) => number;
  private unit = 1;

  constructor(pixelsPerDip: (screen: ScreenInfo) => number) {
    this.pixelsPerDip = pixelsPerDip;
  }

  private setSettled(b: Rect | null): void {
    this.settled = b;
    this.walkFrom = b;
  }

  update(input: AnchorInput): AnchorSnapshot {
    const now = input.now;
    const sample = input.body && input.bodyAt !== null && now - input.bodyAt <= UNHEARD ? input.body : null;
    const feet = input.placement ?? input.body;
    const under = (feet && input.screens.find((s) => contains(s.frame, midX(feet), feet.y))) ?? input.screens[0];
    this.unit = under ? this.pixelsPerDip(under) : 1;
    if (sample) {
      this.lastFreshAt = input.bodyAt;
      this.liveHead = input.head ?? null;
    }

    if (input.dragging) {
      this.motion = 'dragging';
      this.dragEndedAt = null;
    } else if (this.motion === 'dragging') {
      this.dragEndedAt ??= now;
      if (now - this.dragEndedAt >= DRAG_GRACE) {
        this.motion = 'settled';
        this.dragEndedAt = null;
      }
    }

    let refresh = false;
    if (input.figure !== this.figure) {
      this.figure = input.figure;
      this.samples = {};
      this.visualSamples = {};
      this.posture = 'standing';
      this.nextPosture = null;
      this.wantsSample = true;
      refresh = this.motion !== 'dragging';
    }
    if (sample) this.track(sample, now);
    const p = input.placement;
    if (p && !sameRect(p, this.placement)) {
      this.placement = p;
      this.wantsSample = true;
      refresh = true;
      if (this.motion === 'moving') this.motion = 'settled';
      if (this.motion !== 'dragging' && this.body) this.setSettled(this.body);
    } else if (this.motion === 'dragging' && sample && this.boxBody) {
      this.box = this.box && offset(this.box, midX(sample) - midX(this.boxBody), midY(sample) - midY(this.boxBody));
      this.boxBody = sample;
    } else if (!this.boxBody) {
      this.boxBody = this.body;
    }
    if (this.motion === 'dragging') {
      this.nextPosture = null;
    } else if (sample && this.placement) {
      const seen = this.postureOf(sample, this.placement);
      if (seen === this.posture) this.nextPosture = null;
      else if (this.nextPosture?.posture !== seen) this.nextPosture = { posture: seen, since: now };
      else if (now - this.nextPosture.since >= POSTURE_HOLD) {
        this.posture = seen;
        this.nextPosture = null;
        this.wantsSample = true;
        if (this.motion === 'settled') this.setSettled(sample);
      }
    }
    if (this.wantsSample && this.motion !== 'dragging' && sample && this.placement
      && this.postureOf(sample, this.placement) === this.posture) {
      const pl = this.placement, s = pl.w / 540;
      const e = [...(this.samples[this.posture] ?? []), { lo: (sample.x - midX(pl)) / s, hi: (maxX(sample) - midX(pl)) / s, top: (maxY(sample) - pl.y) / s }];
      this.samples[this.posture] = e.slice(-COLUMN_SAMPLES);
      const v = input.visual;
      if (v) {
        const ve = [...(this.visualSamples[this.posture] ?? []), {
          lo: (v.x - midX(pl)) / s + VISUAL_PADDING, hi: (maxX(v) - midX(pl)) / s - VISUAL_PADDING, top: (maxY(v) - pl.y) / s - VISUAL_PADDING,
        }];
        this.visualSamples[this.posture] = ve.slice(-COLUMN_SAMPLES);
      }
      this.wantsSample = false;
      refresh = true;
    }
    if (refresh && this.placement) {
      const c = column(this.placement, this.visualSamples[this.posture] ?? this.samples[this.posture] ?? []);
      this.box = c;
      this.boxBody = this.body;
      this.headDX = midX(this.placement) - c.x;
    }
    // A flight brings no placement: her column goes with her root until she comes down.
    if (refresh || this.motion === 'dragging') {
      this.grounded = null;
    } else if (sample && this.placement && this.box) {
      const from = this.grounded?.body ?? this.boxBody;
      if (from) {
        const step = walkStep(from.h, this.unit);
        const lifted = sample.y - from.y > step && maxY(sample) - maxY(from) > step;
        if (!this.grounded && lifted && this.motion === 'settled') {
          this.grounded = { box: this.box, body: from };
        } else if (this.grounded && !lifted) {
          this.box = this.grounded.box;
          this.boxBody = this.grounded.body;
          this.grounded = null;
        }
        if (this.grounded && this.boxBody && rootShift(sample, this.boxBody) > step) {
          const d = rootDelta(sample, this.boxBody);
          this.box = offset(this.box, d.dx, d.dy);
          this.boxBody = sample;
        }
      }
    }
    const settledBody = this.box ?? this.settled;
    const pl = this.placement;
    const head = settledBody && { x: settledBody.x + (this.box === null ? settledBody.w / 2 : this.headDX), y: maxY(settledBody), w: 0, h: 0 };
    const on = (x: number, y: number) => input.screens.find((s) => contains(s.frame, x, y)) ?? null;
    // Her feet count when her head is off screen: a bad visual sample can lift her column past the top.
    const herScreen = (head && on(head.x, head.y)) ?? (pl && on(midX(pl), pl.y));
    if (herScreen) this.lastScreenId = herScreen.id;
    const lastScreen = this.lastScreenId === null ? null : input.screens.find((s) => s.id === this.lastScreenId) ?? null;
    const screen = herScreen ?? lastScreen ?? input.screens[0] ?? null;

    let phase: AnchorPhase;
    if (input.hidden) phase = { docked: 'hidden' };
    else if (input.frontFullscreen) phase = { docked: 'fullscreen' };
    else if (this.lastFreshAt === null || now - this.lastFreshAt >= STALE_DOCK) phase = { docked: 'stale' };
    else if (!herScreen) phase = { docked: 'offscreen' };
    else phase = this.motion;
    const stalled = typeof phase !== 'object' && this.lastFreshAt !== null && now - this.lastFreshAt >= STALE;
    return { phase, body: this.body, settledBody, head, screen, lastScreen, liveHead: this.liveHead, stalled };
  }

  private postureOf(b: Rect, p: Rect): Posture {
    const standing = this.samples.standing;
    if (!standing?.length || !(maxY(b) - p.y < LOW_TOP * column(p, standing).h)) return 'standing';
    return b.w > b.h ? 'lying' : 'seated';
  }

  private track(b: Rect, now: number): void {
    this.body = b;
    const center = { x: midX(b), y: midY(b) };
    const settled = this.settled;
    if (!settled) {
      this.setSettled(b);
      return;
    }
    switch (this.motion) {
      case 'dragging':
        this.setSettled(b);
        break;
      case 'settled':
        if (rootShift(b, this.walkFrom ?? settled) > walkStep(settled.h, this.unit)) {
          this.motion = 'moving';
          this.stillCenter = center;
          this.stillSince = now;
          this.swayCenter = center;
          this.swaySince = now;
        }
        break;
      case 'moving':
        if (Math.hypot(center.x - this.swayCenter.x, center.y - this.swayCenter.y) > walkStep(settled.h, this.unit)) {
          this.swayCenter = center;
          this.swaySince = now;
        }
        if (Math.hypot(center.x - this.stillCenter.x, center.y - this.stillCenter.y) > DEAD_ZONE * this.unit) {
          this.stillCenter = center;
          this.stillSince = now;
        }
        if (now - this.stillSince >= SETTLE || now - this.swaySince >= SWAY_SETTLE) {
          this.motion = 'settled';
          if (shift(b, settled) >= FOLLOW_STEP * this.unit) this.setSettled(b);
          this.walkFrom = b;
        }
        break;
    }
  }
}
