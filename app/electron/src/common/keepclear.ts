import { fnv1a64 } from './agentd.ts';
import { boxContains, boxGrow, boxIntersection } from './c3.ts';
import type { Rect } from './placement.ts';

type KeepClearKind = 'text_input' | 'caret' | 'control' | 'dialog' | 'banner' | 'ime' | 'video' | 'game';
const PRIORITY: KeepClearKind[] = ['dialog', 'banner', 'caret', 'text_input', 'ime', 'control', 'video', 'game'];

export interface KeepClearRect { kind: KeepClearKind; frame: Rect }
type KeepClearOutput = { send: { id: string; kind: KeepClearKind; rects: Rect[] } } | 'drop';

/** Seconds and points (times `unit`, the placement units per point). */
export const KEEP_CLEAR = { settle: 1.2, typingPause: 1.5, cooldown: 8, margin: 8, maxRects: 8, idGrid: 32, rememberedIds: 32,
  controlKeep: 10, near: 120 } as const;

/** A half goes away from zero. */
const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));

/** Frames on a 32 pt grid, so a few points of jitter keep the id. */
function keepClearId(hits: KeepClearRect[], unit: number): string {
  const grid = KEEP_CLEAR.idGrid * unit;
  const keys = hits.map((h) => `${[h.frame.x, h.frame.y, h.frame.w, h.frame.h].map((v) => String(round(v / grid))).join(',')}:${h.kind}`)
    .sort();
  return `kc-${fnv1a64(keys.join(';'))}`;
}

export function gap(a: Rect, b: Rect): number {
  return Math.hypot(Math.max(b.x - (a.x + a.w), 0, a.x - (b.x + b.w)), Math.max(b.y - (a.y + a.h), 0, a.y - (b.y + b.h)));
}

const rank = (kind: KeepClearKind) => PRIORITY.indexOf(kind);

export class KeepClearState {
  private runSince: number | null = null;
  private cooldownUntil = -Infinity;
  private sentIds: string[] = [];
  private outstanding = false;

  update(rects: KeepClearRect[], body: Rect | null, keyIdle: number, blocked: boolean, now: number, unit: number): KeepClearOutput | null {
    const valid = rects.filter((r) => r.frame.w > 0 && r.frame.h > 0);
    const hits = blocked || body === null ? [] : valid.filter((r) => boxIntersection(boxGrow(r.frame, KEEP_CLEAR.margin * unit), body) !== null);
    if (hits.length === 0) {
      this.runSince = null;
      if (!this.outstanding) return null;
      this.outstanding = false;
      this.sentIds = [];
      return 'drop';
    }
    const since = this.runSince ?? now;
    this.runSince = since;
    const urgent = hits.some((h) => h.kind === 'dialog' || h.kind === 'banner');
    if (now - since < KEEP_CLEAR.settle || (!urgent && (keyIdle < KEEP_CLEAR.typingPause || now < this.cooldownUntil))) return null;
    const id = keepClearId(hits, unit);
    if (this.sentIds.includes(id)) return null;
    const ordered = [...hits].sort((a, b) => rank(a.kind) - rank(b.kind));
    const others = valid.filter((r) => !hits.includes(r)).sort((a, b) => gap(a.frame, body!) - gap(b.frame, body!));
    this.cooldownUntil = now + KEEP_CLEAR.cooldown;
    this.sentIds.push(id);
    if (this.sentIds.length > KEEP_CLEAR.rememberedIds) this.sentIds.splice(0, this.sentIds.length - KEEP_CLEAR.rememberedIds);
    this.outstanding = true;
    const kind = ordered[0]!.kind;
    // A screen-wide video or game rect would leave the host no spot clear of a smaller target.
    const sent = kind === 'video' || kind === 'game' ? [...ordered, ...others]
      : [...ordered, ...others].filter((r) => r.kind !== 'video' && r.kind !== 'game');
    return { send: { id, kind, rects: sent.slice(0, KEEP_CLEAR.maxRects).map((r) => r.frame) } };
  }
}

/** The controls the user pressed in the last `controlKeep` seconds. */
export class ControlTargets {
  private controls: { frame: Rect; at: number }[] = [];

  rects(now: number): Rect[] {
    this.controls = this.controls.filter((c) => now - c.at < KEEP_CLEAR.controlKeep);
    return this.controls.map((c) => c.frame);
  }

  press(at: { x: number; y: number }, passThrough: readonly Rect[], now: number): void {
    const frame = passThrough.findLast((r) => boxContains(r, at));
    if (frame) this.controls = [...this.controls.filter((c) => JSON.stringify(c.frame) !== JSON.stringify(frame)), { frame, at: now }];
  }
}

export class NearClickCount {
  private presses: number[] = [];

  click(ts: number, p: { x: number; y: number }, bounds: Rect | null, hit: boolean, unit: number): void {
    if (hit || bounds === null || gap({ ...p, w: 0, h: 0 }, bounds) > KEEP_CLEAR.near * unit) return;
    this.presses = [...this.presses.filter((t) => ts - t < 10), ts];
  }

  count(now: number): number {
    return this.presses.filter((t) => now - t < 10).length;
  }
}
