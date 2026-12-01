import { boxIntersection, type Box } from './c3.ts';
import { fitOccluders, type SurfaceWindow } from './surfaces.ts';

export interface WindowPose {
  rects: Box[];
  peek: number;
  push: number;
  climb: number;
}

export const restWindowPose: WindowPose = { rects: [], peek: 0, push: 0, climb: 0 };

/** The exposed side alongside the upper body, in desktop coordinates on either platform. */
export function sideContact(body: Box, window: SurfaceWindow) {
  const cx = body.x + body.w / 2;
  const candidates = window.edges.flatMap(({ side, segments }) => {
    if (side !== 'left' && side !== 'right') return [];
    const sign = side === 'left' ? -1 : 1;
    const x = window.frame.x + (sign > 0 ? window.frame.w : 0);
    const distance = Math.abs(cx - x);
    if (distance > body.w * 0.65) return [];
    const hand = body.y + body.h * 0.5;
    const visible = segments.filter(([lo, hi]) => hi >= body.y + 0.28 * body.h && lo <= body.y + 0.72 * body.h);
    return visible.map(([lo, hi]) => ({ sign, distance, handY: Math.max(lo + 0.5, Math.min(hi - 0.5, hand)) }));
  });
  return candidates.sort((a, b) => a.distance - b.distance)[0];
}

/** Her free-standing depth is immediately behind an identified window. Other windows may pass in front of it. */
export class WindowPlay {
  private anchor: Pick<SurfaceWindow, 'window_id' | 'generation'> | null = null;
  private behind = true;
  private lastWindows: SurfaceWindow[] | null = null;
  private contact: { id: number; generation: number; sign: number; start: number } | null = null;
  private brace: { id: number; generation: number; sign: number; until: number } | null = null;

  climbTarget(windows: readonly SurfaceWindow[], body: Box, yDown: boolean, displayId: number | null): SurfaceWindow | null {
    const w = windows.find(w => w.window_id === this.anchor?.window_id && w.generation === this.anchor.generation);
    if (!w || !this.behind || w.display_id !== displayId || !boxIntersection(w.frame, body)) return null;
    const foot = yDown ? body.y + body.h : body.y;
    const top = yDown ? w.frame.y : w.frame.y + w.frame.h;
    const rise = yDown ? foot - top : top - foot;
    if (rise < 0.35 * body.h || rise > 2.5 * body.h) return null;
    const centre = body.x + body.w / 2;
    const left = centre < w.frame.x + w.frame.w / 2;
    const rim = left ? w.frame.x : w.frame.x + w.frame.w;
    if (Math.abs(centre - rim) > 0.5 * body.h) return null;
    const grip = foot + (yDown ? -1 : 1) * body.h * 0.6;
    const side = w.edges.find(e => e.side === (left ? 'left' : 'right'));
    const crest = w.edges.find(e => e.side === 'top');
    const start = Math.min(grip, top), end = Math.max(grip, top);
    if (!side?.segments.some(([lo, hi]) => lo <= start + 2 && hi >= end - 2)) return null;
    if (!crest?.segments.some(([lo, hi]) => hi - lo >= body.w * 0.55 && Math.max(lo - rim, rim - hi, 0) <= body.h * 0.6)) return null;
    return w;
  }

  reset(): void { this.anchor = this.contact = this.brace = this.lastWindows = null; this.behind = true; }

  frame(windows: SurfaceWindow[], body: Box, dragging: boolean, now: number, quiet: boolean, visual: Box = body): WindowPose {
    if (dragging) {
      this.reset();
      this.lastWindows = windows;
      const touched = windows.find(w => sideContact(body, w));
      const side = touched && sideContact(body, touched);
      if (!touched || !side || quiet) return restWindowPose;
      const stride = Math.max(body.h * 0.34, 1);
      const phase = Math.sin((body.y - touched.frame.y) * Math.PI / stride);
      return { ...restWindowPose, climb: phase };
    }
    let anchor = windows.find(w => w.window_id === this.anchor?.window_id && w.generation === this.anchor.generation);
    // Let the character appear at launch. A window newly opened, raised or moved over her then establishes her depth.
    if (this.lastWindows && this.lastWindows !== windows) {
      const previous = this.lastWindows;
      if (!anchor && this.anchor) {
        const oldAnchor = previous.find(w => w.window_id === this.anchor!.window_id && w.generation === this.anchor!.generation);
        const survivor = oldAnchor && previous.slice(0, previous.indexOf(oldAnchor)).findLast(prior =>
          windows.some(w => w.window_id === prior.window_id && w.generation === prior.generation));
        if (survivor) {
          anchor = windows.find(w => w.window_id === survivor.window_id && w.generation === survivor.generation);
          this.behind = true;
        }
      }
      const moved = windows.find(w => {
        if (!boxIntersection(visual, w.frame)) return false;
        const old = previous.find(p => p.window_id === w.window_id && p.generation === w.generation);
        return !old || w.order < old.order || old.frame.x !== w.frame.x || old.frame.y !== w.frame.y
          || old.frame.w !== w.frame.w || old.frame.h !== w.frame.h;
      });
      if (moved && (!anchor || !this.behind && moved.window_id === anchor.window_id) && !(this.brace && now <= this.brace.until && moved.window_id === this.brace.id)) {
        anchor = moved;
        this.behind = true;
      }
    }
    this.lastWindows = windows;
    this.anchor = anchor ?? null;
    if (!anchor) { this.contact = this.brace = null; return restWindowPose; }
    const boundary = anchor.order + (this.behind ? 1 : 0);
    const rects = fitOccluders(windows.filter(w => w.order < boundary && boxIntersection(visual, w.frame) !== null).map(w => w.frame));
    const front = windows.find(w => w.order <= anchor!.order && sideContact(body, w));
    const side = front && sideContact(body, front);
    if (!front || !side || quiet) { this.contact = this.brace = null; return { ...restWindowPose, rects }; }
    if (this.contact?.id !== front.window_id || this.contact.generation !== front.generation || this.contact.sign !== side.sign) {
      this.contact = { id: front.window_id, generation: front.generation, sign: side.sign, start: now };
    }
    const push = this.brace?.id === front.window_id && this.brace.generation === front.generation && now < this.brace.until ? -this.brace.sign : 0;
    return { rects, peek: front.order < boundary && now - this.contact.start >= 0.28 && !push ? side.sign : 0, push, climb: 0 };
  }

  /** A deliberate character drop against an exposed side can push that one window once. */
  drop(windows: SurfaceWindow[], body: Box, now: number, push: boolean) {
    this.lastWindows = windows;
    this.anchor = windows.find(w => boxIntersection(w.frame, body)) ?? null;
    this.behind = false;
    if (!push) return null;
    for (const w of windows) {
      const side = sideContact(body, w);
      if (!side) continue;
      this.anchor = w;
      this.brace = { id: w.window_id, generation: w.generation, sign: side.sign, until: now + 0.8 };
      return { window: w, direction: -side.sign, handY: side.handY };
    }
    return null;
  }
}
