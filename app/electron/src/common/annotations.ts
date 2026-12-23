// The annotations she draws over other apps' windows (feed event `annotations`).
import {
  ANNOTATION_KINDS, type AnnotationKind, type AnnotationStyle, type InlineSpace, type PageAnnotation, type PageTypography,
} from '../../../../protocol/ui-bridge/annotations.mts';
import type { HelperY } from './attention.ts';
import { type Box, boxContains } from './c3.ts';
import { placementToCss } from './desktop-layout.ts';
import { finite, isObject } from './json.ts';
import type { Point, Rect } from './placement.ts';
import type { RawWindow } from './surfaces.ts';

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

const MAX_ANNOTATIONS = 8;
const MAX_ID = 64;
const MAX_TEXT = 80;
const MAX_DRAW_MS = 2000;
const DEFAULT_DRAW_MS = 300;

const KINDS: readonly string[] = ANNOTATION_KINDS;
const HEX = /^#[0-9a-f]{6}$/i;
const absent = (v: unknown) => v === undefined || v === null;

function readTypography(value: unknown): PageTypography | null {
  if (!isObject(value)) return null;
  const { family, size, weight, ink, paper, layout } = value;
  const color = (s: unknown): s is string => typeof s === 'string' && HEX.test(s);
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
  return isObject(v) && v.stroke === 'ink' && typeof v.color === 'string' && HEX.test(v.color) ? { stroke: 'ink', color: v.color } : null;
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
    const started = a.kind === 'pointer' && !a.from && start ? { from: start } : {};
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
    const { x, y } = w.bounds;
    placed.push({ ...a, rect: { ...a.rect, x: x + a.rect.x, y: y + a.rect.y }, ...(a.from && { from: { x: x + a.from.x, y: y + a.from.y } }), ...started });
  }
  return { placed, gone };
}

export function boxAt(placed: readonly Annotation[], p: Point): Annotation | null {
  return placed.findLast((a) => a.kind === 'box' && boxContains(a.rect, p)) ?? null;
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

export function pageAnnotation(a: Annotation, s: PageSpace): PageAnnotation {
  const from = a.from && globalToPage({ ...a.from, w: 0, h: 0 }, s);
  const rect = globalToPage(a.rect, s);
  const sx = rect.width / a.rect.w, sy = rect.height / a.rect.h;
  const space = a.space && {
    x: a.space.x * sx, y: a.space.y * sy, width: a.space.width * sx, height: a.space.height * sy,
    above: a.space.above * sy, size: a.space.size * sy, lineHeight: a.space.lineHeight * sy,
  };
  const points = a.points?.map(p => ({ x: rect.x + rect.width * p.x, y: rect.y + rect.height * p.y }));
  const { id, kind, fading, breaks, angles, typography, text } = a;
  // Sent to the page as JSON, which drops what is undefined.
  return { id, kind, rect, fading, points, breaks, angles, from: from && { x: from.x, y: from.y }, typography, space, text, drawMs: a.draw_ms };
}
