import type { Rect } from './attention.ts';

/** A source id the media page draws from pushed key frames, `display:<CGDirectDisplayID>`, not from a Chromium track. */
export const PUSHED_FEED = 'display:';

export interface SourceTile {
  id: string;
  bounds: Rect;
  /** Its longer side in points, what a pixel is at 100 % scaling: the size its text is laid out for. */
  points: number;
}

/** `windowId`: the one window it hides; a picture that left this window out needs no mask for it. */
export interface Mask extends Rect { windowId?: number }

export interface RenderRequest {
  tiles: SourceTile[];
  crop: Rect | null;
  masks: Mask[];
  allowed?: Rect[];
  /** The windows that may show now: a picture taken without one of them keeps its mask over what was under it. */
  shown: number[];
  side: number;
  /** Squares of 28 by 28 pixels, begun ones too, that a desktop picture has at most; absent: any number. */
  patches?: number;
  purpose: 'desktop' | 'control';
  generation: number;
  force?: boolean;
  /** Tell once (`MEDIA_CHANGED`) when the screen no longer is as this desktop picture. */
  watch?: boolean;
}

/** A part of a picture: its left, top, right and bottom, as fractions of the whole. */
export type Part = [number, number, number, number];

/** A picture of the followed window or display, from the track `sources` opened for it. */
export interface MotionRequest {
  motion: Part;
  /** What to paint over, in the coordinates of `bounds`, the display's place. */
  masks: Rect[];
  bounds: Rect | null;
  side: number;
  /** Give the whole of the same frame too. */
  whole?: boolean;
}

export interface MotionPicture {
  jpeg: Uint8Array;
  whole?: Uint8Array;
  /** When it was drawn, in ms since the epoch. */
  at: number;
  /** When its frame was captured, in ms of the system's steady clock. */
  time: number;
}

/** Changed squares and their column span, zero-based and end-exclusive. An unchanged row is [0, 0, 0]. */
export type ChangedRow = [count: number, firstColumn: number, pastLastColumn: number];

export interface Picture {
  data: string;
  width: number;
  height: number;
  at: number;
  /** Pixel boxes in tiles order, the display under the cursor first. */
  views?: Rect[];
  /** The squares of 32 by 32 pixels of the large view that differ from the desktop picture before: none for a strip thinner than one,
   *  as a line of text or a progress bar, and null when none was compared. */
  changed?: number | null;
  /** Changed 32-pixel squares per row of the large view, including thin strips. Absent when not compared. */
  changedRows?: ChangedRow[];
  /** A pushed picture from before what may show changed: it is cut to the earlier area as well. */
  stale?: boolean;
}

/** One Annex B H.264 key frame. */
export interface VideoPicture {
  avc: string;
  width: number;
  height: number;
  at: number;
  /** The windows it was captured without. */
  excluded: number[];
}

export function sameBounds(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** The masks and allowed areas a purpose draws under from `since`. */
export interface Cover { since: number; masks: Mask[]; allowed?: Rect[] }

/** Adds the request's cover when it changed, and drops those that ended before `oldest`, the oldest capture still drawable. */
export function noteCover(history: Cover[], masks: Mask[], allowed: Rect[] | undefined, now: number, oldest: number): Cover[] {
  const last = history.at(-1);
  const next = last && JSON.stringify([last.masks, last.allowed]) === JSON.stringify([masks, allowed]) ? history
    : [...history, { since: last ? now : -Infinity, masks, allowed }];
  let i = next.length - 1;
  while (i > 0 && next[i].since > oldest) i--;
  return next.slice(i);
}

/** When a picture of tiles was captured (each pushed tile's time, undefined for a live track read `now`) and what it is
 * drawn under: every mask in force since then, and each allowed set since then, to be intersected. */
export function coverFor(history: Cover[], times: (number | undefined)[], now: number): { at: number; masks: Mask[]; allowed: Rect[][] } {
  const at = Math.min(now, ...times.filter(t => t !== undefined));
  let i = history.length - 1;
  while (i > 0 && history[i].since > at) i--;
  const since = history.slice(i);
  return { at, masks: since.flatMap(c => c.masks), allowed: since.flatMap(c => c.allowed ? [c.allowed] : []) };
}

/** Draws a key frame on a pushed feed; rejects when the feed is gone, so the shell never counts it as drawn. Null ends it. */
export async function pushTo(feed: { open(): boolean; push?(frame: VideoPicture | null): Promise<void> } | undefined,
                             frame: VideoPicture | null): Promise<void> {
  if (!frame) return feed?.push?.(null);
  if (!feed?.push || !feed.open()) throw new Error('stream_ended');
  await feed.push(frame);
}

export interface MediaReader {
  // Tracks stop when the last lease goes. The followed window or display has a track of its own.
  sources(ids: string[], fps: number, sharing: number | null, motion: string | null): Promise<void>;
  read(request: RenderRequest): Promise<Picture | null>;
  motion(request: MotionRequest): Promise<MotionPicture>;
  /** Called when the screen has changed since a picture whose request asked to `watch` it. */
  changed: (() => void) | null;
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

/** Pixels of the large view for each point of its display: text of 11 points reads, and with more pixels hardly better. */
const DENSITY = 1.05;
/** The longer side of the large view at least, where its display has the pixels and the limit leaves them. */
const LEAST_SIDE = 1568;
/** The width of the strip with the other displays at most. */
const STRIP = 320;

/** The desktop picture of displays with these pixels, the first as the large view, `points` on its longer side. The picture stays within
 *  `side` and `patches` (see RenderRequest): the model would get a larger one made smaller, and its places in it would be off. */
export function desktopLayout(sizes: { width: number; height: number }[], points: number, side: number, patches = Infinity) {
  const active = sizes[0], count = sizes.length - 1, longest = Math.max(active.width, active.height);
  const sized = (long: number) => {
    const main = { x: 0, y: 0, width: Math.max(1, Math.floor(active.width * long / longest)),
      height: Math.max(1, Math.floor(active.height * long / longest)) };
    const column = count ? Math.min(STRIP, Math.max(1, Math.round(main.width / 4))) : 0, width = main.width + column;
    return { main, column, fits: Math.max(width, main.height) <= side && Math.ceil(width / 28) * Math.ceil(main.height / 28) <= patches };
  };
  let long = Math.min(longest, Math.max(LEAST_SIDE, Math.round(points * DENSITY)));
  while (!sized(long).fits) long--;
  const { main, column } = sized(long);
  const slot = count ? Math.floor(main.height / count) : 0;
  if (count && !slot) throw new Error('capture_failed');
  const views = [main, ...sizes.slice(1).map((s, i) => {
    const ratio = Math.min(column / s.width, slot / s.height);
    const w = Math.max(1, Math.floor(s.width * ratio)), h = Math.max(1, Math.floor(s.height * ratio));
    return { x: main.width + Math.floor((column - w) / 2), y: slot * i + Math.floor((slot - h) / 2), width: w, height: h };
  })];
  return { width: main.width + column, height: main.height, views };
}

/** Map a native display rectangle to one tile, including a negative screen origin. Clip at the tile when painting. */
export function withinView(rect: Rect, source: Rect, view: Rect): Rect {
  const local = project(rect, source, view.width, view.height);
  return { ...local, x: local.x + view.x, y: local.y + view.y };
}

export const MEDIA_REQUEST = 'collaboration:media';
export const MEDIA_REPLY = 'collaboration:picture';
export const MEDIA_CHANGED = 'collaboration:changed';
/** What the shell asks of the media page: its sources, a picture, or a pushed feed's next key frame (null ends the feed). */
export type MediaMessage = RenderRequest | MotionRequest | { ids: string[]; fps: number; sharing: number | null; motion: string | null }
  | { push: string; frame: VideoPicture | null };
export const PANEL_ACTION = 'collaboration:action';
export const PANEL_STATE = 'collaboration:state';
export interface PanelRequest { token: string; label: string }
/** agentd's live sub-phases that the panel shows as `responding`. */
export const RESPONDING_PHASES: readonly string[] = ['readingView', 'lookingUp', 'readingResult'];
export const MEDIA_ROLE = '--aac-capture-worker';
export const PANEL_ROLE = '--aac-collaboration-panel';
