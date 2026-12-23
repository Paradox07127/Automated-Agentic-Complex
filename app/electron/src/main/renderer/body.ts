import { type Box, type Capsule, capsuleHit, capsulesBox, capsulesOf } from '../../common/c3.ts';
import type { A2cMessage } from '../../common/c3.generated.ts';

/** Where she is, from her `hit_capsules` and `window_frame` on one connection; every point and box in global points. */
export class AvatarBody {
  frame: Box | null = null;
  capsules: Capsule[] = [];
  private bounds: Box | null = null;
  /** The capsules came in global points, else in window points. */
  private global = false;

  message(m: A2cMessage): void {
    if (m.type === 'window_frame') this.frame = m.frame;
    else if (m.type === 'hit_capsules') {
      this.capsules = capsulesOf(m);
      this.bounds = capsulesBox(this.capsules);
      this.global = m.space === 'global';
    }
  }

  /** The capsules' bounds; null without capsules, or for window ones without a `window_frame`. */
  get box(): Box | null { return this.placed(this.bounds); }

  /** A box of the last `hit_capsules`. */
  placed(box: Box | null): Box | null {
    if (box === null || this.global) return box;
    return this.frame && { ...box, x: box.x + this.frame.x, y: box.y + this.frame.y };
  }

  hit(g: { x: number; y: number }): boolean {
    const origin = this.global ? { x: 0, y: 0 } : this.frame;
    return origin !== null && capsuleHit({ x: g.x - origin.x, y: g.y - origin.y }, this.capsules);
  }
}
