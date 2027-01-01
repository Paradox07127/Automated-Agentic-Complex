// The annotations she draws over other apps' windows (feed event `annotations`).
import type {
  AnnotationKind, AnnotationStyle, InlineSpace, PageAnnotation, PageTypography,
} from '../../../../protocol/ui-bridge/annotations.mts';
import type { HelperY } from './attention.ts';
import { type Box, boxContains } from './c3.ts';
import { placementToCss } from './desktop-layout.ts';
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
  act?: boolean;
  breaks?: number[];
  typography?: PageTypography;
  space?: InlineSpace;
  angles?: [number, number];
  text?: string;
  window_id?: number;
  /** The window a mark in global points is about, which her look and her unit need. */
  about?: number;
  draw_ms: number;
}

const MAX_ANNOTATIONS = 8;
const DEFAULT_DRAW_MS = 300;

/** The feed's `annotations` event: agentd has checked every field of it. */
export interface FeedAnnotations {
  annotations: (Omit<Annotation, 'rect' | 'draw_ms'> & { rect: { x: number; y: number; width: number; height: number }; draw_ms?: number })[];
  style?: AnnotationStyle;
}

/** The annotations of `body` in order, without a repeated id and those past MAX_ANNOTATIONS (`extra`). */
export function readAnnotations(body: FeedAnnotations): { annotations: Annotation[]; extra: number } {
  const own = body.annotations.filter((a, i, all) => all.findIndex((b) => b.id === a.id) === i);
  return { extra: Math.max(0, own.length - MAX_ANNOTATIONS), annotations: own.slice(0, MAX_ANNOTATIONS)
    .map(({ rect: { x, y, width: w, height: h }, draw_ms = DEFAULT_DRAW_MS, ...a }) => ({ ...a, rect: { x, y, w, h }, draw_ms })) };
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

/** Points sampled along each side of a rect; a line without a height has a share too. */
const COVER_SAMPLES = 8;

/** The share of `r` under the rects `over`, 0 to 1. */
export function coveredShare(r: Rect, over: readonly Rect[]): number {
  let covered = 0;
  for (let i = 0; i < COVER_SAMPLES; i++) {
    for (let j = 0; j < COVER_SAMPLES; j++) {
      const p = { x: r.x + r.w * (i + 0.5) / COVER_SAMPLES, y: r.y + r.h * (j + 0.5) / COVER_SAMPLES };
      if (over.some((o) => boxContains(o, p))) covered += 1;
    }
  }
  return covered / COVER_SAMPLES ** 2;
}

/** The page draws nothing of it but its text, which stands beside or in its rect. */
export const textOnly = (a: Annotation): boolean => a.text !== undefined && (a.typography !== undefined || ['label', 'note', 'hand'].includes(a.kind));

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
  const { id, kind, fading, act, breaks, angles, typography, text } = a;
  // Sent to the page as JSON, which drops what is undefined.
  return { id, kind, rect, fading, act, points, breaks, angles, from: from && { x: from.x, y: from.y }, typography, space, text, drawMs: a.draw_ms };
}
