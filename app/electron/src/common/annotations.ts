// The annotations she draws over other apps' windows (feed event `annotations`): the list read from agentd's body, each
// annotation's global rect from the window it hangs on, and that rect in the annotation page's CSS px.
import type { HelperY } from './attention.ts';
import type { Box } from './c3.ts';
import { placementToCss } from './desktop-layout.ts';
import type { Point, Rect } from './placement.ts';
import type { RawWindow } from './surfaces.ts';

/** Measured by the host only. Offsets from the original anchor, in native units until page projection. */
export interface InlineSpace {
  x: number; y: number; width: number; height: number;
  above: number; size: number; lineHeight: number;
}

export interface PageTypography {
  family: 'sans' | 'serif' | 'mono';
  size: number;
  weight: number;
  ink: string;
  paper: string;
  layout: 'inline' | 'aside' | 'card';
}

export type AnnotationKind = 'box' | 'ring' | 'arrow' | 'label' | 'pointer' | 'line' | 'arc' | 'path' | 'ink' | 'highlight' | 'hand' | 'note' | 'sketch';

/** `rect` and `from` are in global points (top-left origin, y down, as `windows.list` bounds), or inside the window
 *  `window_id` with its top left as origin. */
export interface Annotation {
  id: string;
  kind: AnnotationKind;
  rect: Box;
  /** arrow and pointer only; a pointer without it starts at her figure (`pointerStart`). */
  from?: Point;
  points?: Point[];
  fading?: boolean;
  breaks?: number[];
  typography?: PageTypography;
  space?: InlineSpace;
  angles?: [number, number];
  text?: string;
  window_id?: number;
  draw_ms: number;
}

/** How the character draws her annotations; without one they are the page's plain lines. */
export interface AnnotationStyle {
  stroke: 'ink';
  /** `#RRGGBB`. */
  color: string;
}

/** An annotation as the page draws it: rects and points in its CSS px, top-left origin. */
export interface PageAnnotation {
  id: string;
  kind: AnnotationKind;
  rect: { x: number; y: number; width: number; height: number };
  from?: Point;
  points?: Point[];
  fading?: boolean;
  breaks?: number[];
  typography?: PageTypography;
  space?: InlineSpace;
  angles?: [number, number];
  text?: string;
  drawMs: number;
}

export const MAX_ANNOTATIONS = 8;
export const MAX_ID = 64;
export const MAX_TEXT = 80;
export const MAX_DRAW_MS = 2000;
export const DEFAULT_DRAW_MS = 300;

const KINDS: readonly string[] = ['box', 'ring', 'arrow', 'label', 'pointer', 'line', 'arc', 'path', 'ink', 'highlight', 'hand', 'note', 'sketch'];
const STROKES: readonly string[] = ['ink'];
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const absent = (v: unknown) => v === undefined || v === null;

function readTypography(value: unknown): PageTypography | null {
  if (!isObject(value)) return null;
  const { family, size, weight, ink, paper, layout } = value;
  const color = (s: unknown): s is string => typeof s === 'string' && /^#[0-9a-f]{6}$/i.test(s);
  if ((family !== 'sans' && family !== 'mono' && family !== 'serif') ||
      (layout !== 'inline' && layout !== 'aside' && layout !== 'card') ||
      !finite(size) || !Number.isInteger(size) || size < 12 || size > 28 ||
      !finite(weight) || ![400, 500, 600, 700].includes(weight) || !color(ink) || !color(paper)) return null;
  return { family, size, weight, ink, paper, layout };
}

function readOne(v: unknown): Annotation | null {
  if (!isObject(v)) return null;
  const { id, kind, rect: r, from: f, text, window_id: windowId, draw_ms: drawMs } = v;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID || typeof kind !== 'string' || !KINDS.includes(kind)) return null;
  if (!isObject(r) || ![r.x, r.y, r.width, r.height].every(finite) || !((r.width as number) > 0 && (r.height as number) > 0)) return null;
  const typography = readTypography(v.typography);
  if (v.typography !== undefined && (!typography || (kind !== 'note' && kind !== 'label'))) return null;
  const pointed = (kind === 'arrow' || kind === 'pointer') && !(kind === 'pointer' && absent(f));
  if (pointed && !(isObject(f) && finite(f.x) && finite(f.y))) return null;
  let points: Point[] | undefined, breaks: number[] | undefined, angles: [number, number] | undefined;
  if (['line', 'path', 'ink', 'highlight', 'sketch'].includes(kind)) {
    if (!Array.isArray(v.points) || v.points.length < 2 || v.points.length > 128) return null;
    points = [];
    for (const p of v.points) {
      if (!isObject(p) || !finite(p.x) || !finite(p.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return null;
      points.push({ x: p.x, y: p.y });
    }
  }
  if (kind === 'sketch' && points) {
    const lifts = v.breaks ?? [];
    if (!Array.isArray(lifts) || lifts.length > 31) return null;
    let start = 0;
    for (const end of lifts) {
      if (!Number.isInteger(end) || end < start + 2 || end > points.length - 2) return null;
      start = end;
    }
    breaks = lifts;
  }
  if (kind === 'arc') {
    if (!Array.isArray(v.angles) || v.angles.length !== 2 || !v.angles.every(finite)) return null;
    const [a, b] = v.angles;
    if (a === b || Math.abs(b - a) >= 360) return null;
    angles = [a, b];
  }
  if (absent(text) ? kind === 'label' || kind === 'hand' || kind === 'note' : typeof text !== 'string' || text.length === 0 || [...text].length > (kind === 'note' ? 160 : MAX_TEXT)) return null;
  if (!absent(windowId) && !(Number.isInteger(windowId) && (windowId as number) > 0)) return null;
  if (!absent(drawMs) && !(finite(drawMs) && drawMs >= 0 && drawMs <= MAX_DRAW_MS)) return null;
  return {
    id, kind: kind as AnnotationKind, rect: { x: r.x as number, y: r.y as number, w: r.width as number, h: r.height as number },
    ...(typography && { typography }),
    ...(v.fading === true && { fading: true }), ...(points && { points }), ...(breaks && { breaks }), ...(angles && { angles }),
    ...(pointed && { from: { x: (f as Point).x, y: (f as Point).y } }),
    ...(typeof text === 'string' && { text }),
    ...(!absent(windowId) && { window_id: windowId as number }),
    draw_ms: absent(drawMs) ? DEFAULT_DRAW_MS : drawMs as number,
  };
}

function readStyle(v: unknown): AnnotationStyle | null {
  if (!isObject(v) || typeof v.stroke !== 'string' || !STROKES.includes(v.stroke)) return null;
  return typeof v.color === 'string' && /^#[0-9a-f]{6}$/i.test(v.color) ? { stroke: v.stroke as 'ink', color: v.color } : null;
}

/** The `annotations` of `body` in order: an invalid one or a repeated id is dropped (`invalid`), those past
 *  MAX_ANNOTATIONS too (`extra`). Its `style`, when valid; any other is left out. */
export function parseAnnotations(body: unknown): { annotations: Annotation[]; style?: AnnotationStyle; invalid: number; extra: number } {
  const list = isObject(body) && Array.isArray(body.annotations) ? body.annotations : [];
  const style = isObject(body) ? readStyle(body.style) : null;
  const annotations: Annotation[] = [];
  let invalid = 0, extra = 0;
  for (const v of list) {
    const a = readOne(v);
    if (a === null || annotations.some((b) => b.id === a.id)) invalid += 1;
    else if (annotations.length === MAX_ANNOTATIONS) extra += 1;
    else annotations.push(a);
  }
  return { annotations, ...(style && { style }), invalid, extra };
}

/** `r` inside a window whose `windows.list` bounds are `bounds`, in global points. */
export function windowToGlobal(r: Box, bounds: Box): Box {
  return { x: bounds.x + r.x, y: bounds.y + r.y, w: r.w, h: r.h };
}

/** Where a pointer without `from` starts, in global points: the center of the top half of her figure `figure` (C3). */
export function pointerStart(figure: Box, helperY: HelperY, mainHeight: number): Point {
  return { x: figure.x + figure.w / 2, y: helperY(figure.y, figure.h, mainHeight) + figure.h / 4 };
}

/** Each annotation's rect and `from` in global points over `windows` (the last `windows.list`; null before one): those whose
 *  window it does not list are `gone`, and with no list yet an annotation on a window is neither. `start`: a pointer's
 *  `from` when it has none (`pointerStart`); null leaves it without. */
export function placeAnnotations(list: readonly Annotation[], windows: readonly RawWindow[] | null, start: Point | null = null):
  { placed: Annotation[]; gone: string[] } {
  const placed: Annotation[] = [], gone: string[] = [];
  for (const a of list) {
    const started = a.kind === 'pointer' && !a.from && start ? { from: { ...start } } : {};
    if (a.window_id === undefined) {
      placed.push({ ...a, ...started });
      continue;
    }
    if (windows === null) continue;
    const w = windows.find((x) => x.id === a.window_id);
    if (!w) {
      gone.push(a.id);
      continue;
    }
    const from = a.from && windowToGlobal({ ...a.from, w: 0, h: 0 }, w.bounds);
    placed.push({ ...a, rect: windowToGlobal(a.rect, w.bounds), ...(from && { from: { x: from.x, y: from.y } }), ...started });
  }
  return { placed, gone };
}

/** The topmost (last) box of `placed` (placeAnnotations' global rects) whose rect holds global point `p`; null for none. */
export function boxAt(placed: readonly Annotation[], p: Point): Annotation | null {
  for (let i = placed.length - 1; i >= 0; i -= 1) {
    const { kind, rect: r } = placed[i];
    if (kind === 'box' && p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h) return placed[i];
  }
  return null;
}

/** How the page's window lies: `visible` is the frame it covers in the placement space, `scale` placement units per CSS px. */
export interface PageSpace {
  helperY: HelperY;
  mainHeight: number;
  /** A C3 global rect in the placement space. */
  fromC3(b: Box): Rect;
  visible: Rect;
  scale: number;
}

/** A global rect (top-left origin) in the page's CSS px, top-left origin of its visible frame. */
export function globalToPage(r: Box, s: PageSpace): { x: number; y: number; width: number; height: number } {
  const p = s.fromC3({ x: r.x, y: s.helperY(r.y, r.h, s.mainHeight), w: r.w, h: r.h });
  const f = placementToCss(p, s.scale), vis = placementToCss(s.visible, s.scale);
  return { x: f.x - vis.x, y: vis.y + vis.h - (f.y + f.h), width: f.w, height: f.h };
}

/** A placed annotation as the page draws it. */
export function pageAnnotation(a: Annotation, s: PageSpace): PageAnnotation {
  const from = a.from && globalToPage({ ...a.from, w: 0, h: 0 }, s);
  const rect = globalToPage(a.rect, s);
  const sx = rect.width / a.rect.w, sy = rect.height / a.rect.h;
  const space = a.space && {
    x: a.space.x * sx, y: a.space.y * sy, width: a.space.width * sx, height: a.space.height * sy,
    above: a.space.above * sy, size: a.space.size * sy, lineHeight: a.space.lineHeight * sy,
  };
  const points = a.points?.map(p => ({ x: rect.x + rect.width * p.x, y: rect.y + rect.height * p.y }));
  return { id: a.id, kind: a.kind, rect, ...(a.fading && { fading: true }), ...(points && { points }), ...(a.breaks && { breaks: a.breaks }), ...(a.angles && { angles: a.angles }), ...(from && { from: { x: from.x, y: from.y } }),
    ...(a.typography && { typography: a.typography }), ...(space && { space }),
    ...(a.text !== undefined && { text: a.text }), drawMs: a.draw_ms };
}
