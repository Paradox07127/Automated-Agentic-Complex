// Desktop-window play: the observation of the windows around her that goes to agentd (`POST /behavior/window_scene`),
// and agentd's decision as the C3 `window_play` pose. agentd decides depth, peek, push, give-way and where she may sit; this file
// only measures and applies.
import { boxGrow, boxIntersection, boxUnion, type Box } from './c3.ts';
import { fitOccluders, type SurfaceWindow } from './surfaces.ts';

export interface WindowPose {
  rects: Box[];
  peek: number;
  push: number;
  rim?: { x: number; y: number };
}

export const restWindowPose: WindowPose = { rects: [], peek: 0, push: 0 };

/** Against the previous read: not listed before, its order went down, or its frame changed. */
export type WindowChange = 'new' | 'raised' | 'moved';
export type Her = 'free' | 'dragging' | 'dropped' | 'attached';

type SceneWindow = Pick<SurfaceWindow, 'window_id' | 'generation' | 'display_id' | 'order' | 'frame' | 'edges'>;

export interface WindowScene {
  display_id: number | null;
  y_down: boolean;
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
  recheck_s: number | null;
  why: string;
}

export const restDecision: WindowDecision = { mask: [], pose: { peek: 0, push: 0 }, covered: null, push: null,
  recheck_s: null, why: 'rest' };

/** `maxWindows` and `maxPointed` in a scene; seconds: `heartbeat` between posts of a scene, `gap` at least between posts
 *  of a changed one, `walkGap` when only she moved or her annotations changed, `answer` without a reply after which she
 *  rests, `maskedRead` at most between reads while she is masked. */
export const SCENE = { maxWindows: 16, maxPointed: 4, heartbeat: 2, gap: 0.1, walkGap: 0.25, answer: 1, maskedRead: 0.25,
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

const sceneWindow = (w: SurfaceWindow): SceneWindow => ({
  window_id: w.window_id, generation: w.generation, display_id: w.display_id, order: w.order, frame: w.frame, edges: w.edges });

/** The listed windows near her, front to back, at most SCENE.maxWindows. */
export function sceneWindows(windows: readonly SurfaceWindow[], body: Box, visual: Box): SceneWindow[] {
  const reach = boxGrow(boxUnion(body, visual), 0.7 * body.w);
  return windows.filter(w => boxIntersection(w.frame, reach)).slice(0, SCENE.maxWindows).map(sceneWindow);
}

/** The listed windows of `ids` (newest annotation first) that `near` leaves out, in that order, at most SCENE.maxPointed. */
export function pointedWindows(windows: readonly SurfaceWindow[], ids: readonly number[], near: readonly SceneWindow[]): SceneWindow[] {
  return ids.flatMap(id => (near.some(w => w.window_id === id) ? [] : windows.filter(w => w.window_id === id)))
    .slice(0, SCENE.maxPointed).map(sceneWindow);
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
  const rects = fitOccluders(windows.filter(w => d.mask.includes(w.window_id) && boxIntersection(visual, w.frame) !== null).map(w => w.frame));
  return { rects, peek: d.pose.peek, push: d.pose.push, ...(d.pose.rim && { rim: d.pose.rim }) };
}
