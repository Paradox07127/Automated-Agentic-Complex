// Her size and the height of her standing line while 调整全身 or a gesture edits them. Rects are in the placement space (y up).
import { placementBox } from './desktop-anchor.ts';
import { boxContains } from './c3.ts';
import { type AvatarPlacement, type Point, type Rect, type ScreenInfo, screenUnderFoot } from './placement.ts';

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
  /** Both, live while editing; also the entry ones on a cancel that undoes a change. */
  onChange(scale: number, ground: number): void;
  /** The final ones, on 完成. */
  onCommit(scale: number, ground: number): void;
}

export class ResizeMode {
  private readonly entry: { scale: number; ground: number };
  private readonly visibleHeight: number;
  scale: number;
  ground: number;
  private readonly c: ResizeCallbacks;

  /** `ground`: her standing line above the bottom of a visible frame `visibleHeight` high. */
  constructor(scale: number, ground: number, visibleHeight: number, callbacks: ResizeCallbacks) {
    this.visibleHeight = visibleHeight;
    this.scale = clampScale(scale);
    this.ground = this.clampGround(ground, this.scale);
    this.entry = { scale: this.scale, ground: this.ground };
    this.c = callbacks;
  }

  /** The lowest standing line at her size. */
  get groundMin(): number {
    return groundLimits(this.visibleHeight, this.scale).min;
  }

  /** The 角色大小 row: `scale` kept in 0.5–2. */
  set(scale: number): void { this.apply(scale, this.ground); }

  /** The 地面高度 row: `ground` kept within its limits. */
  setGround(ground: number): void { this.apply(this.scale, ground); }

  /** 恢复默认: back to 100 % and the line to the bottom of the visible frame. */
  restoreDefault(): void { this.apply(DEFAULT_SCALE, DEFAULT_GROUND); }

  done(): void { this.c.onCommit(this.scale, this.ground); }

  /** Back to the entry scale and line. */
  cancel(): void { this.apply(this.entry.scale, this.entry.ground); }

  private apply(scale: number, ground: number): void {
    const s = clampScale(scale), g = this.clampGround(ground, s);
    if (s === this.scale && g === this.ground) return;
    this.scale = s;
    this.ground = g;
    this.c.onChange(s, g);
  }

  private clampGround(g: number, scale: number): number {
    const { min, max } = groundLimits(this.visibleHeight, scale);
    return Math.min(Math.max(g, min), max);
  }
}

export interface ResizeStart {
  frame: Rect;
  scale: number;
  /** The visible frame of the screen under her foot, which the overlay covers. */
  visible: Rect;
  /** All of that screen. */
  screen: Rect;
}

/** Below the bottom edge the anchor has no screen or DPI of its own. Use the display reported with it. */
export function resizeStart(placement: AvatarPlacement | null, windowFrame: Rect | null,
  screens: ScreenInfo[], unitAt: (p: Point) => number): ResizeStart | null {
  const screen = placement
    ? screens.find((s) => boxContains(s.frame, placement)) ?? screens.find((s) => s.id === placement.displayId) ?? screens[0]
    : windowFrame && screenUnderFoot(windowFrame, screens);
  if (!screen) return null;
  const frame = placement ? placementBox(placement.x, placement.y, placement.scale * unitAt(screen.frame)) : windowFrame!;
  return { frame, scale: placement?.scale ?? 1, visible: screen.visibleFrame, screen: screen.frame };
}
