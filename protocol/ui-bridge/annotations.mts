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

/** `hold`: she waits `drawMs` over the point in the middle of `rect` before she acts there. */
export type AnnotationKind = 'box' | 'ring' | 'arrow' | 'label' | 'pointer' | 'line' | 'arc' | 'path' | 'ink' | 'highlight' | 'hand' | 'note' | 'sketch' | 'hold';

/** `ink`: her character's brush in `color`, `#RRGGBB`; `cursor`: a mouse pointer of hers, and plain lines for what she draws;
 *  without a style, plain lines. */
export type AnnotationStyle = { stroke: 'ink'; color: string } | { stroke: 'cursor' };

/** An annotation as the page draws it: rects and points in its CSS px, top-left origin. */
export interface PageAnnotation {
  id: string;
  kind: AnnotationKind;
  rect: { x: number; y: number; width: number; height: number };
  /** arrow and pointer: where the arrow starts and the pointer flies from. */
  from?: Point;
  points?: Point[];
  fading?: boolean;
  /** It shows where she acts now. */
  act?: boolean;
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
