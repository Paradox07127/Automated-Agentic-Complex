// 调整大小's resize mode: one uniform scale in 0.5–2, set from the panel with her foot's midpoint fixed, and the height of
// her standing line; and where it starts. Rects are in the placement space (y up).
import { type Point, type Rect, type ScreenInfo, screenUnderFoot } from './placement.ts';

export type ResizePhase = 'editing' | 'committed' | 'cancelled';

/** Metrics.avatarScale. */
const SCALE_MIN = 0.5, SCALE_MAX = 2;
const DEFAULT_SCALE = 1;
/** Her standing line on the bottom of the visible frame. */
const DEFAULT_GROUND = 0;

const clampScale = (s: number) => Math.min(Math.max(s, SCALE_MIN), SCALE_MAX);

export interface ResizeCallbacks {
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
  readonly initialScale: number;
  readonly initialFrame: Rect;
  readonly initialGround: number;
  readonly maximumScale: number;
  /** The farthest standing line either way: a third of the visible frame's height above its bottom or below it, as the
   *  page's 地面高度 row ends. */
  readonly groundMax: number;
  /** Her size at scale 1. */
  private readonly base: { w: number; h: number };
  scale: number;
  frame: Rect;
  ground: number;
  phase: ResizePhase = 'editing';
  private readonly c: ResizeCallbacks;

  /** `frame` is her rect at `scale`; `ground` her standing line above the bottom of a visible frame `visibleHeight` high. */
  constructor(frame: Rect, scale: number, maximumScale: number, ground: number, visibleHeight: number, callbacks: ResizeCallbacks) {
    const upper = Number.isFinite(maximumScale) ? Math.min(Math.max(maximumScale, SCALE_MIN), SCALE_MAX) : SCALE_MAX;
    const s = Math.min(clampScale(scale), upper);
    this.maximumScale = upper;
    this.initialScale = this.scale = s;
    this.initialFrame = this.frame = frame;
    this.groundMax = Math.max(visibleHeight / 3, 0);
    this.initialGround = this.ground = this.clampGround(ground);
    this.base = { w: frame.w / s, h: frame.h / s };
    this.c = callbacks;
  }

  /** The 大小 row: `scale` kept in 0.5–2 and below the largest, anchored at the foot's midpoint. */
  set(scale: number): void {
    if (this.phase !== 'editing') return;
    const foot = { x: this.frame.x + this.frame.w / 2, y: this.frame.y };
    this.apply(Math.min(clampScale(scale), this.maximumScale), (w) => ({ x: foot.x - w / 2, y: foot.y }));
  }

  /** The 地面高度 row: `ground` kept within a third of the visible frame's height of its bottom, above or below. */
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
    const resized = this.scale !== this.initialScale || !sameRect(this.frame, this.initialFrame);
    const moved = this.ground !== this.initialGround;
    this.scale = this.initialScale;
    this.frame = this.initialFrame;
    this.ground = this.initialGround;
    this.phase = 'cancelled';
    if (resized) this.c.onScaleChange(this.scale, this.frame);
    if (moved) this.c.onGroundChange(this.ground);
    this.c.onFinish();
  }

  private clampGround(g: number): number {
    return Math.min(Math.max(g, -this.groundMax), this.groundMax);
  }

  private apply(scale: number, origin: (w: number, h: number) => Point): void {
    const w = this.base.w * scale, h = this.base.h * scale, o = origin(w, h), frame = { x: o.x, y: o.y, w, h };
    if (scale === this.scale && sameRect(frame, this.frame)) return;
    this.scale = scale;
    this.frame = frame;
    this.c.onScaleChange(this.scale, this.frame);
  }
}

const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

export interface ResizeStart {
  frame: Rect;
  scale: number;
  maximumScale: number;
  /** The visible frame of the screen under her foot, which the overlay covers. */
  visible: Rect;
  /** The fullscreen viewport; only it has a floor for her standing line. */
  fullscreen: boolean;
}

/** Her rect at her scale, the largest scale and her screen; null without a frame or a
 *  screen. `placement` is her last reported one, `windowFrame` the last `window_frame`'s; `unitAt` the placement units
 *  per point at a point. */
export function resizeStart(fullscreen: boolean, placement: { x: number; y: number; scale: number } | null, windowFrame: Rect | null,
  screens: ScreenInfo[], unitAt: (p: Point) => number): ResizeStart | null {
  // The fullscreen anchor is the bottom centre; scale 1 is 540×780 pt.
  const unit = placement ? unitAt(placement) : 1;
  const frame = fullscreen && placement
    ? { x: placement.x - 270 * placement.scale * unit, y: placement.y, w: 540 * placement.scale * unit, h: 780 * placement.scale * unit }
    : windowFrame;
  if (!frame) return null;
  const screen = screenUnderFoot(frame, screens);
  if (!screen) return null;
  const v = screen.visibleFrame, k = unitAt({ x: v.x + v.w / 2, y: v.y + v.h / 2 });
  // The window viewport fits the entire 540×780 pt surface inside its screen; the preview promises no more.
  return { frame, scale: placement?.scale ?? 1, maximumScale: fullscreen ? 2 : Math.min(2, v.w / (540 * k), v.h / (780 * k)), visible: v,
    fullscreen };
}
