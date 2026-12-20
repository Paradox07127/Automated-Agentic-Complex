// The annotations she draws over other apps' windows, as the annotation page draws them (`annotate.onState`).

export interface Point { x: number; y: number }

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

export const ANNOTATION_KINDS = ['box', 'ring', 'arrow', 'label', 'pointer', 'line', 'arc', 'path', 'ink', 'highlight', 'hand', 'note', 'sketch'] as const;
export type AnnotationKind = typeof ANNOTATION_KINDS[number];

/** How her character draws them; without one they are the page's plain lines. */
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
  /** arrow and pointer: where the arrow starts and the pointer flies from. */
  from?: Point;
  points?: Point[];
  fading?: boolean;
  breaks?: number[];
  typography?: PageTypography;
  /** A locally measured text column relative to rect, in CSS px. */
  space?: InlineSpace;
  angles?: [number, number];
  /** label always; the other kinds may have one. */
  text?: string;
  /** How long the line takes to draw. */
  drawMs: number;
}
