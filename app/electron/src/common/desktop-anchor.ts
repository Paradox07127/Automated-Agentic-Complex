import { UNHEARD } from './c3.ts';
import { boxContains } from './c3.ts';
import { type AvatarPlacement, maxX, maxY, midX, type Rect, type ScreenInfo } from './placement.ts';

/** What her renderer said last. */
export interface AnchorSample {
  body: Rect | null;
  /** `body` with her standing width, once that is measured. */
  stand: Rect | null;
  /** What shows of her; on Windows only in the half-body view. */
  visual: Rect | null;
  head: Rect | null;
  /** When her renderer was last heard with `body` in place. */
  bodyAt: number | null;
  moving: boolean;
  dragging: boolean;
  placement: AvatarPlacement | null;
  now: number;
}

export interface AnchorInput extends Omit<AnchorSample, 'placement'> {
  hidden: boolean;
  frontFullscreen: boolean;
  screens: ScreenInfo[];
  placement: Rect | null;
}

type DockPhase = 'hidden' | 'fullscreen' | 'offscreen' | 'stale';

interface AnchorSnapshot {
  docked: DockPhase | null;
  dragging: boolean;
  box: Rect | null;
  face: Rect | null;
  screen: ScreenInfo | null;
  lastScreen: ScreenInfo | null;
  stalled: boolean;
}

/** Seconds. */
const STALE = 3;
const STALE_DOCK = 10;
const DRAG_GRACE = 0.15;

function mostOn(box: Rect, screens: ScreenInfo[]): ScreenInfo | null {
  const shows = ({ frame: f }: ScreenInfo) => Math.max(0, Math.min(maxX(box), maxX(f)) - Math.max(box.x, f.x)) * Math.max(0, Math.min(maxY(box), maxY(f)) - Math.max(box.y, f.y));
  const most = screens.reduce<ScreenInfo | null>((a, b) => (a && shows(a) >= shows(b) ? a : b), null);
  return most && shows(most) > 0 ? most : null;
}

/** The render is 540 × 780 points at `scale` 1, bottom-centred on her feet. */
export function placementBox(x: number, y: number, scale: number): Rect {
  return { x: x - 270 * scale, y, w: 540 * scale, h: 780 * scale };
}

export class AnchorTracker {
  private box: Rect | null = null;
  private face: Rect | null = null;
  private dragUntil = -Infinity;
  /** Until she was first heard, since the first look. */
  private heardAt: number | null = null;
  private lastScreenId: number | null = null;

  update(input: AnchorInput): AnchorSnapshot {
    const { now, placement: p, screens } = input, seen = input.stand ?? input.body;
    if (input.dragging) this.dragUntil = now + DRAG_GRACE;
    this.heardAt ??= now;
    if (seen && input.bodyAt !== null && now - input.bodyAt <= UNHEARD) {
      this.heardAt = input.bodyAt;
      this.box = seen;
      this.face = input.head;
    }
    const { box } = this, on = (x: number, y: number) => screens.find((s) => boxContains(s.frame, { x, y })) ?? null;
    // Her feet count when her head is off screen, then what shows of her: on an edge both can be off it.
    const herScreen = (box && on(midX(box), maxY(box))) ?? (p && on(midX(p), p.y)) ?? (box && mostOn(box, screens));
    if (herScreen) this.lastScreenId = herScreen.id;
    const lastScreen = screens.find((s) => s.id === this.lastScreenId) ?? null, age = now - this.heardAt;
    const docked = input.hidden ? 'hidden' : input.frontFullscreen ? 'fullscreen' : age >= STALE_DOCK ? 'stale' : herScreen || !box ? null : 'offscreen';
    return { docked, dragging: now < this.dragUntil, box, face: this.face, screen: herScreen ?? lastScreen ?? screens[0] ?? null, lastScreen,
      stalled: !docked && age >= STALE };
  }
}
