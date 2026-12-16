import type { Rect } from './attention.ts';

export interface SourceTile {
  id: string;
  bounds: Rect;
}

export interface RenderRequest {
  tiles: SourceTile[];
  crop: Rect | null;
  masks: Rect[];
  allowed?: Rect[];
  side: number;
  purpose: 'desktop' | 'motion' | 'control';
  generation: number;
  force?: boolean;
}

export interface Picture {
  data: string;
  width: number;
  height: number;
  at: number;
  change: number;
}

export interface MediaReader {
  // One active reader per source. Tracks stop when the last lease goes.
  sources(ids: string[], fps: number): Promise<void>;
  read(request: RenderRequest): Promise<Picture | null>;
  dispose(): void;
}

export function extent(boxes: Rect[]): Rect {
  const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y));
  return { x, y, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height: Math.max(...boxes.map(b => b.y + b.height)) - y };
}

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function contains(a: Rect, b: Rect): boolean {
  return a.x <= b.x && a.y <= b.y && b.x + b.width <= a.x + a.width && b.y + b.height <= a.y + a.height;
}

export function project(b: Rect, area: Rect, width: number, height: number): Rect {
  const sx = width / area.width, sy = height / area.height;
  return { x: (b.x - area.x) * sx, y: (b.y - area.y) * sy, width: b.width * sx, height: b.height * sy };
}

export const MEDIA_REQUEST = 'collaboration:media';
export const MEDIA_REPLY = 'collaboration:picture';
export const PANEL_ACTION = 'collaboration:action';
export const PANEL_STATE = 'collaboration:state';
export const MEDIA_ROLE = '--aac-capture-worker';
export const PANEL_ROLE = '--aac-collaboration-panel';
