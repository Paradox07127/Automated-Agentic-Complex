// 调整大小's resize mode: one uniform scale with her foot's midpoint fixed, and the height of her standing line. Rects are in
// the placement space (y up).
import { placementBox } from './desktop-anchor.ts';
import { type AvatarPlacement, contains, type Point, type Rect, sameRect, type ScreenInfo, screenUnderFoot } from './placement.ts';

type ResizePhase = 'editing' | 'committed' | 'cancelled';

const SCALE_MIN = 0.5;
export const SCALE_MAX = 2;
const DEFAULT_SCALE = 1;
/** Her standing line on the bottom of the visible frame. */
const DEFAULT_GROUND = 0;
/** How far under the bottom her line goes at most, points at scale 1: half of her still shows (the renderer's PC_FLOOR_SINK_PT). */
const GROUND_SINK = 320;

/** Her standing line and how far it goes, in points above the bottom of the visible frame. */
export interface GroundLine { at: number; min: number; max: number }

/** A third of the visible frame's height either way; under its bottom at most half of her at `scale`. */
export function groundLimits(visibleHeight: number, scale: number): { min: number; max: number } {
  const max = visibleHeight / 3;
  return { min: -Math.min(max, GROUND_SINK * scale), max };
}

const clampScale = (s: number) => Math.min(Math.max(s, SCALE_MIN), SCALE_MAX);

interface ResizeCallbacks {
  /** Live scale and frame while editing; also the entry values on a cancel that undoes a change. */
  onScaleChange(scale: number, frame: Rect): void;
  /** Live standing line while editing; also the entry one on a cancel that undoes a change. */
  onGroundChange(ground: number): void;
  /** Final scale, frame and standing line, once, on 完成. */
  onCommit(scale: number, frame: Rect, ground: number): void;
  /** After 完成 or a cancel. */
  onFinish(): void;
}

export class ResizeMode {
  private readonly entry: { scale: number; frame: Rect; ground: number };
  private readonly visibleHeight: number;
  /** Her size at scale 1. */
  private readonly base: { w: number; h: number };
  scale: number;
  frame: Rect;
  ground: number;
  phase: ResizePhase = 'editing';
  private readonly c: ResizeCallbacks;

  /** `frame` is her rect at `scale`; `ground` her standing line above the bottom of a visible frame `visibleHeight` high. */
  constructor(frame: Rect, scale: number, ground: number, visibleHeight: number, callbacks: ResizeCallbacks) {
    const s = clampScale(scale);
    this.scale = s;
    this.frame = frame;
    this.visibleHeight = visibleHeight;
    this.ground = this.clampGround(ground);
    this.entry = { scale: s, frame, ground: this.ground };
    this.base = { w: frame.w / s, h: frame.h / s };
    this.c = callbacks;
  }

  /** The lowest standing line at her size. */
  get groundMin(): number {
    return groundLimits(this.visibleHeight, this.scale).min;
  }

  /** The 大小 row: `scale` kept in 0.5–2, anchored at the foot's midpoint. */
  set(scale: number): void {
    if (this.phase !== 'editing') return;
    const s = clampScale(scale), w = this.base.w * s, h = this.base.h * s;
    const frame = { x: this.frame.x + (this.frame.w - w) / 2, y: this.frame.y, w, h };
    if (s !== this.scale || !sameRect(frame, this.frame)) {
      this.scale = s;
      this.frame = frame;
      this.c.onScaleChange(s, frame);
    }
    this.setGround(this.ground);
  }

  /** The 地面高度 row: `ground` kept within its limits. */
  setGround(ground: number): void {
    if (this.phase !== 'editing') return;
    const g = this.clampGround(ground);
    if (g === this.ground) return;
    this.ground = g;
    this.c.onGroundChange(g);
  }

  /** 恢复默认: back to 100 % anchored at the foot's midpoint, and the line to the bottom of the visible frame; stays in resize mode. */
  restoreDefault(): void {
    this.set(DEFAULT_SCALE);
    this.setGround(DEFAULT_GROUND);
  }

  /** 完成 or Return. */
  done(): void {
    if (this.phase !== 'editing') return;
    this.phase = 'committed';
    this.c.onCommit(this.scale, this.frame, this.ground);
    this.c.onFinish();
  }

  /** Esc or a press outside: back to the entry scale and line, no commit. */
  cancel(): void {
    if (this.phase !== 'editing') return;
    const { scale, frame, ground } = this.entry, resized = scale !== this.scale || !sameRect(frame, this.frame), moved = ground !== this.ground;
    Object.assign(this, this.entry);
    this.phase = 'cancelled';
    if (resized) this.c.onScaleChange(this.scale, this.frame);
    if (moved) this.c.onGroundChange(this.ground);
    this.c.onFinish();
  }

  private clampGround(g: number): number {
    const { min, max } = groundLimits(this.visibleHeight, this.scale);
    return Math.min(Math.max(g, min), max);
  }
}

export interface ResizeStart {
  frame: Rect;
  scale: number;
  /** The visible frame of the screen under her foot, which the overlay covers. */
  visible: Rect;
}

/** Below the bottom edge the anchor has no screen or DPI of its own. Use the display reported with it. */
export function resizeStart(placement: AvatarPlacement | null, windowFrame: Rect | null,
  screens: ScreenInfo[], unitAt: (p: Point) => number): ResizeStart | null {
  const screen = placement
    ? screens.find((s) => contains(s.frame, placement.x, placement.y)) ?? screens.find((s) => s.id === placement.displayId) ?? screens[0]
    : windowFrame && screenUnderFoot(windowFrame, screens);
  if (!screen) return null;
  const frame = placement ? placementBox(placement.x, placement.y, placement.scale * unitAt(screen.frame)) : windowFrame!;
  return { frame, scale: placement?.scale ?? 1, visible: screen.visibleFrame };
}
