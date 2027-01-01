// Desktop-window play: the observation of the windows around her that goes to agentd (`POST /behavior/window_scene`),
// and agentd's decision as the C3 `window_play` pose. agentd decides depth, peek, push, give-way and where she may sit; this file
// only measures and applies.
import { boxGrow, boxIntersection, boxUnion, type Box } from './c3.ts';
import type { SurfaceWindow } from './surfaces.ts';

export interface WindowPose {
  rects: Box[];
  peek: number;
  push: number;
  rim?: { x: number; y: number };
}

export const restWindowPose: WindowPose = { rects: [], peek: 0, push: 0 };

export type Her = 'free' | 'dragging' | 'dropped' | 'attached';

type SceneWindow = Pick<SurfaceWindow, 'window_id' | 'generation' | 'display_id' | 'order' | 'frame' | 'edges'> & {
  /** Points a second it moves to the right. */
  vx: number;
};

export interface WindowScene {
  display_id: number | null;
  y_down: boolean;
  /** The main display's height: agentd needs it to find a place on the screen where y runs up. */
  main_height: number;
  screens: { display_id: number; frame: Box }[];
  body: Box;
  visual: Box;
  her: Her;
  /** The share of her body not under windows in front of the one she sits on; null unless attached. */
  attached_visible: number | null;
  /** A press that began on a nearby window's frame or title band moves that window. */
  window_drag: boolean;
  /** The front app's frontmost listed window, her walks' and `windows` near her or not, and the share of her body it covers. */
  front: { window_id: number; generation: number; frame: Box; fraction: number } | null;
  windows: SceneWindow[];
  /** The listed windows her annotations are on that `windows` leaves out; only agentd's guide reads them. */
  pointed: SceneWindow[];
}

export interface WindowDecision {
  mask: number[];
  pose: Pick<WindowPose, 'peek' | 'push' | 'rim'>;
  covered: { window_id: number; generation: number; frame: Box } | null;
  push: { window_id: number; generation: number; direction: number; hand_y: number } | null;
  /** She dodges or staggers from this window. */
  hit: { window_id: number; from: 'left' | 'right'; fast: boolean } | null;
  recheck_s: number | null;
  why: string;
}

export const restDecision: WindowDecision = { mask: [], pose: { peek: 0, push: 0 }, covered: null, push: null, hit: null,
  recheck_s: null, why: 'rest' };

/** `maxWindows` and `maxPointed` in a scene; seconds: `heartbeat` between posts of a scene, `gap` at least between posts
 *  of a changed one, `walkGap` when only she moved or her annotations changed, `answer` without a reply after which she
 *  rests, `maskedRead` at most between reads while she is masked, `ahead` before a moving window is near her from which
 *  it is listed. */
export const SCENE = { maxWindows: 16, maxPointed: 4, heartbeat: 2, gap: 0.1, walkGap: 0.25, answer: 1, maskedRead: 0.25, ahead: 0.35,
  keyGrid: 4 } as const;

/** Area of the union of boxes. */
function unionArea(rects: readonly Box[]): number {
  const xs = [...new Set(rects.flatMap(r => [r.x, r.x + r.w]))].sort((a, b) => a - b);
  const ys = [...new Set(rects.flatMap(r => [r.y, r.y + r.h]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 1; i < xs.length; i += 1) {
    for (let j = 1; j < ys.length; j += 1) {
      if (rects.some(r => r.x <= xs[i - 1]! && xs[i]! <= r.x + r.w && r.y <= ys[j - 1]! && ys[j]! <= r.y + r.h)) {
        area += (xs[i]! - xs[i - 1]!) * (ys[j]! - ys[j - 1]!);
      }
    }
  }
  return area;
}

/** The share of `body` outside every rect. */
export function visibleShare(body: Box, rects: readonly Box[]): number {
  const parts = rects.flatMap(r => boxIntersection(r, body) ?? []);
  return Math.min(1, Math.max(0, 1 - unionArea(parts) / (body.w * body.h)));
}

/** Seconds of reads a speed is taken over, and points a second it is rounded to. */
const SPEED = { over: 0.15, step: 50 };

/** How fast windows move sideways as wholes; a resize and a single jump are no movement. */
export class WindowSpeeds {
  private readonly reads = new Map<number, { t: number; generation: number; left: number; right: number }[]>();
  private speeds: ReadonlyMap<number, number> = new Map();

  read(windows: readonly SurfaceWindow[], now: number): void {
    const listed = new Set(windows.map(w => w.window_id));
    for (const id of this.reads.keys()) if (!listed.has(id)) this.reads.delete(id);
    for (const { window_id, generation, frame } of windows) {
      const last = { t: now, generation, left: frame.x, right: frame.x + frame.w };
      const before = this.reads.get(window_id)?.filter(r => r.generation === generation && now - r.t <= SPEED.over) ?? [];
      this.reads.set(window_id, [...before, last]);
    }
  }

  /** Points a second to the right by window id, without those that stand; the same map while nothing differs. */
  at(now: number): ReadonlyMap<number, number> {
    const next = new Map<number, number>();
    for (const [id, reads] of this.reads) {
      const first = reads[0], last = reads.at(-1);
      if (!first || !last || now - last.t > SPEED.over) continue;
      const left = last.left - first.left, right = last.right - first.right;
      const moves = reads.filter((r, i) => i > 0 && (r.left - reads[i - 1]!.left) * left > 0 && (r.right - reads[i - 1]!.right) * right > 0).length;
      if (left * right <= 0 || moves < 2) continue;
      const v = Math.sign(left) * Math.min(Math.abs(left), Math.abs(right)) / (last.t - first.t);
      if (Math.abs(v) >= SPEED.step / 2) next.set(id, Math.round(v / SPEED.step) * SPEED.step);
    }
    if (next.size !== this.speeds.size || [...next].some(([id, v]) => this.speeds.get(id) !== v)) this.speeds = next;
    return this.speeds;
  }
}

const sceneWindow = (w: SurfaceWindow, speeds: ReadonlyMap<number, number>): SceneWindow => ({
  window_id: w.window_id, generation: w.generation, display_id: w.display_id, order: w.order, frame: w.frame, edges: w.edges,
  vx: speeds.get(w.window_id) ?? 0 });

/** The listed windows near her or within SCENE.ahead of it, front to back, at most SCENE.maxWindows. */
export function sceneWindows(windows: readonly SurfaceWindow[], body: Box, visual: Box, speeds: ReadonlyMap<number, number>): SceneWindow[] {
  const reach = boxGrow(boxUnion(body, visual), 0.7 * body.w);
  const soon = (w: SurfaceWindow) => boxUnion(w.frame, { ...w.frame, x: w.frame.x + (speeds.get(w.window_id) ?? 0) * SCENE.ahead });
  return windows.filter(w => boxIntersection(soon(w), reach)).slice(0, SCENE.maxWindows).map(w => sceneWindow(w, speeds));
}

/** The listed windows of `ids` (newest annotation first) that `near` leaves out, in that order, at most SCENE.maxPointed. */
export function pointedWindows(windows: readonly SurfaceWindow[], ids: readonly number[], near: readonly SceneWindow[],
  speeds: ReadonlyMap<number, number>): SceneWindow[] {
  return ids.flatMap(id => (near.some(w => w.window_id === id) ? [] : windows.filter(w => w.window_id === id)))
    .slice(0, SCENE.maxPointed).map(w => sceneWindow(w, speeds));
}

/** What decides whether a scene changed: geometry on a SCENE.keyGrid grid; only `her` while she is dragged. */
export function sceneKey(scene: WindowScene | null): string {
  if (scene === null) return 'null';
  if (scene.her === 'dragging') return JSON.stringify({ her: scene.her });
  const grid = (b: Box) => [b.x, b.y, b.w, b.h].map(v => Math.round(v / SCENE.keyGrid));
  return JSON.stringify({ ...scene, body: grid(scene.body), visual: grid(scene.visual),
    attached_visible: scene.attached_visible === null ? null : Math.round(scene.attached_visible * 100),
    front: scene.front && { ...scene.front, frame: grid(scene.front.frame), fraction: Math.round(scene.front.fraction * 100) } });
}

/** The pose for agentd's decision over this read: the frames of its mask windows near her, in front to back order. */
export function applyDecision(d: WindowDecision, windows: readonly SurfaceWindow[], visual: Box): WindowPose {
  const rects = windows.filter(w => d.mask.includes(w.window_id) && boxIntersection(visual, w.frame) !== null).map(w => w.frame);
  return { rects, peek: d.pose.peek, push: d.pose.push, ...(d.pose.rim && { rim: d.pose.rim }) };
}
