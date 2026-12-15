// Desktop-window play: the observation of the windows around her that goes to agentd (`POST /behavior/window_scene`),
// and agentd's decision as the C3 `window_play` pose. agentd decides depth, peek, push, give-way and climbing; this file
// only measures and applies.
import { boxGrow, boxIntersection, boxUnion, type Box } from './c3.ts';
import { isObject } from './json.ts';
import { fitOccluders, type SurfaceWindow } from './surfaces.ts';

export interface WindowPose {
  rects: Box[];
  peek: number;
  push: number;
  climb: number;
  rim?: { x: number; y: number };
}

export const restWindowPose: WindowPose = { rects: [], peek: 0, push: 0, climb: 0 };

/** Against the previous read: not listed before, its order went down, or its frame changed. */
export type WindowChange = 'new' | 'raised' | 'moved';
export type Her = 'free' | 'dragging' | 'dropped' | 'attached';

export type SceneWindow = Pick<SurfaceWindow, 'window_id' | 'generation' | 'display_id' | 'order' | 'frame' | 'edges'>;

export interface WindowScene {
  display_id: number | null;
  y_down: boolean;
  /** Depth play runs: fullscreen viewport, the setting on and the renderer listing `window_play`. */
  play: boolean;
  body: Box;
  visual: Box;
  her: Her;
  /** The share of her body not under windows in front of the one she sits on; null unless attached. */
  attached_visible: number | null;
  /** A press that began on a nearby window's frame or title band moves that window. */
  window_drag: boolean;
  /** The front app's frontmost listed window and the share of her body it covers. */
  front: { window_id: number; generation: number; fraction: number } | null;
  windows: SceneWindow[];
  /** The listed windows her annotations are on that `windows` leaves out; only agentd's guide reads them. */
  pointed: SceneWindow[];
}

export interface WindowDecision {
  mask: number[];
  pose: Pick<WindowPose, 'peek' | 'push' | 'rim'>;
  drag_gesture: boolean;
  covered: { window_id: number; generation: number; frame: Box } | null;
  push: { window_id: number; generation: number; direction: number; hand_y: number } | null;
  recheck_s: number | null;
  why: string;
}

export const restDecision: WindowDecision = { mask: [], pose: { peek: 0, push: 0 }, drag_gesture: false, covered: null, push: null,
  recheck_s: null, why: 'rest' };

/** `maxWindows` and `maxPointed` in a scene; seconds: `heartbeat` between posts of a scene, `gap` at least between posts
 *  of a changed one, `walkGap` when only she moved or her annotations changed, `answer` without a reply after which she
 *  rests, `maskedRead` at most between reads while she is masked. */
export const SCENE = { maxWindows: 16, maxPointed: 4, heartbeat: 2, gap: 0.1, walkGap: 0.25, answer: 1, maskedRead: 0.25,
  keyGrid: 4 } as const;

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

/** The climb gesture's phase while she is dragged along a window's side; 0 without one. */
export function dragPhase(body: Box, windows: readonly SurfaceWindow[]): number {
  const touched = windows.find(w => sideContact(body, w));
  if (!touched) return 0;
  const stride = Math.max(body.h * 0.34, 1);
  return Math.sin((body.y - touched.frame.y) * Math.PI / stride);
}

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
  if (scene.her === 'dragging') return JSON.stringify({ her: scene.her, play: scene.play });
  const grid = (b: Box) => [b.x, b.y, b.w, b.h].map(v => Math.round(v / SCENE.keyGrid));
  return JSON.stringify({ ...scene, body: grid(scene.body), visual: grid(scene.visual),
    attached_visible: scene.attached_visible === null ? null : Math.round(scene.attached_visible * 100),
    front: scene.front && { ...scene.front, fraction: Math.round(scene.front.fraction * 100) } });
}

const isBox = (v: unknown): v is Box => isObject(v) && [v.x, v.y, v.w, v.h].every(n => typeof n === 'number' && Number.isFinite(n));
const isSign = (v: unknown) => v === -1 || v === 0 || v === 1;
const isLean = (v: unknown) => typeof v === 'number' && v >= -1 && v <= 1;

/** agentd's 200 reply; null when it is not one. */
export function readDecision(body: unknown): WindowDecision | null {
  if (!isObject(body) || !Array.isArray(body.mask) || !body.mask.every(Number.isInteger) || !isObject(body.pose)
    || !isLean(body.pose.peek) || !isSign(body.pose.push) || typeof body.drag_gesture !== 'boolean' || typeof body.why !== 'string') return null;
  const rim = body.pose.rim;
  if (rim !== undefined && !(isObject(rim) && Number.isFinite(rim.x) && Number.isFinite(rim.y))) return null;
  const covered = body.covered, push = body.push, recheck = body.recheck_s;
  if (covered !== null && !(isObject(covered) && Number.isInteger(covered.window_id) && Number.isInteger(covered.generation) && isBox(covered.frame))) return null;
  if (push !== null && !(isObject(push) && Number.isInteger(push.window_id) && Number.isInteger(push.generation)
    && (push.direction === -1 || push.direction === 1) && typeof push.hand_y === 'number' && Number.isFinite(push.hand_y))) return null;
  if (recheck !== null && !(typeof recheck === 'number' && recheck > 0)) return null;
  return body as unknown as WindowDecision;
}

/** The pose for agentd's decision over this read: the frames of its mask windows near her, in front to back order. */
export function applyDecision(d: WindowDecision, windows: readonly SurfaceWindow[], visual: Box): WindowPose {
  const rects = fitOccluders(windows.filter(w => d.mask.includes(w.window_id) && boxIntersection(visual, w.frame) !== null).map(w => w.frame));
  return { rects, peek: d.pose.peek, push: d.pose.push, climb: 0, ...(d.pose.rim && { rim: d.pose.rim }) };
}
