// `attention_side` with source `focus`: switching to a window far from her that keeps the focus, and the user starting
// to type (agentd's `/user/coarse` answer), turn her toward the window's side.
import type { Rect } from './attention.ts';

export type Side = 'left' | 'right';

/** FocusSide.distance, .dwell, .interval: points between the window's centre and hers, then seconds; `interval` is the
 *  least time between two turns, from either source. */
export const FOCUS_SIDE = { distance: 300, dwell: 3, interval: 180 } as const;

const midX = (r: Rect) => r.x + r.width / 2;
const midY = (r: Rect) => r.y + r.height / 2;

/** FocusSide: the side of her body the focused window's centre is on. Frames are in one space, e.g. C3 global points. */
export class FocusSide {
  private window: number | null = null;
  private since = 0;
  /** A focus switch not yet answered; her walking or a moved window does not set it. */
  private armed = false;
  private turnedAt = -Infinity;
  private frame: Rect | null = null;
  private body: Rect | null = null;

  /** One sample of the front window and her body; `now` in seconds. Only a switch to another window can earn a turn,
   *  once it has kept the focus for `dwell`. `deliver` false keeps the side for a later sample. */
  sample(window: number | null, frame: Rect | null, body: Rect | null, now: number, deliver: (side: Side) => boolean = () => true): Side | null {
    this.frame = frame;
    this.body = body;
    if (window !== this.window) {
      this.window = window;
      this.since = now;
      this.armed = window !== null;
    }
    if (!this.armed || now - this.since < FOCUS_SIDE.dwell) return null;
    const far = frame && body && Math.hypot(midX(frame) - midX(body), midY(frame) - midY(body)) > FOCUS_SIDE.distance;
    const side = far ? this.side() : null;
    if (side === null || now - this.turnedAt < FOCUS_SIDE.interval) {
      this.armed = false;
      return null;
    }
    if (!deliver(side)) return null;
    this.armed = false;
    this.turnedAt = now;
    return side;
  }

  /** The user began typing: the focused window's side, unless she turned less than `interval` seconds ago. */
  typing(now: number, deliver: (side: Side) => boolean = () => true): Side | null {
    if (now - this.turnedAt < FOCUS_SIDE.interval) return null;
    const side = this.side();
    if (side === null || !deliver(side)) return null;
    this.turnedAt = now;
    return side;
  }

  private side(): Side | null {
    if (this.window === null || !this.frame || !this.body) return null;
    return midX(this.frame) < midX(this.body) ? 'left' : 'right';
  }
}
