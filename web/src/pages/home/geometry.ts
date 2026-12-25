import type { CSSProperties } from 'react';
import { KEY1, KEY2, KEY3, KEY4, SLOT_L, SLOT_R } from './outlines';
import type { Pt } from '../../ui/game/Slab';

// Design coordinates of the watch face: the game's 1920×1080 watch canvas at half size, scaled to the page by useFit.
// Offsets are CSS px from the ring centre, y down.

export const STAGE = { w: 960, h: 540 } as const;
/** Centre of every ring and of the map disc. */
export const C = { x: 480, y: 270 } as const;

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const at = (b: Box): CSSProperties => ({ left: b.left, top: b.top, width: b.width, height: b.height });

const r1 = (v: number) => Math.round(v * 10) / 10;

/** A `w`×`h` box centred `x`, `y` from the ring centre, in stage coordinates. */
function box(x: number, y: number, w: number, h: number): Box {
  return { left: r1(C.x + x - w / 2), top: r1(C.y + y - h / 2), width: r1(w), height: r1(h) };
}

/** A `w`×`h` box centred `x`, `y` from a node's pivot (a zero-size point). */
export function around(x: number, y: number, w: number, h: number): Box {
  return { left: r1(x - w / 2), top: r1(y - h / 2), width: r1(w), height: r1(h) };
}

export interface KeyShape {
  box: Box;
  /** Outline in the key's own px. */
  pts: Pt[];
  /** Where its content centres, in its own px. */
  mid: Pt;
}

/** A shape given in ring-centre coordinates, placed in its bounding box. */
function place(outline: Pt[], mid: Pt): KeyShape {
  const xs = outline.map((p) => p[0]);
  const ys = outline.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const b = box((x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0);
  const local = ([x, y]: Pt) => [r1(C.x + x - b.left), r1(C.y + y - b.top)] as const;
  return { box: b, pts: outline.map(local), mid: local(mid) };
}

/** A sprite's outline (in its unit frame) drawn `w`×`h` centred `x`, `y` from the ring centre; its content centres at
 *  `mid` in the same unit frame. */
function sprite(outline: readonly Pt[], x: number, y: number, w: number, h: number, mid: Pt = [0.5, 0.5]): KeyShape {
  const ring = ([u, v]: Pt) => [x - w / 2 + u * w, y - h / 2 + v * h] as const;
  return place(outline.map(ring), ring(mid));
}

/** The large keys on the left, top to bottom, at their game size and x (half size), raised
 *  40 px to clear the player card; each under the one above with 6 px between their outlines. */
export const LEFT_KEYS = [
  sprite(KEY1, -294.3, -149.2, 145.4, 81.5),
  sprite(KEY2, -322.7, -66.5, 117.4, 82.3),
  sprite(KEY3, -325.9, 17.5, 120, 84.1),
  sprite(KEY4, -305, 92.1, 131, 63.5),
];

/** The right-hand list's rows, two keys a row: 68 px apart (the game's 152 × 0.4165, scaled with the keys), the first at
 *  y −108 with the list at its top. */
export const ROW = { y0: -108, pitch: 68 } as const;
/** Row centres' x along the column, one a row with the list at its top: Group1–9's x (×0.4165 from Group1 at 330), so
 *  the column bows out at the second row and draws in toward the bottom as in the game. */
const ARC_X = [330, 347.5, 338, 314, 287.5, 252.5, 229.6, 206.3, 183] as const;

/** x of a row centre at `y`: the game moves each row along a curve by where it stands in the window
 *  (UIScrollCellSlantEffect, whose code is not read); this takes the line between the rows' places at rest, carried on
 *  past either end. */
export function arcX(y: number): number {
  const t = (y - ROW.y0) / ROW.pitch;
  const i = Math.min(Math.max(Math.floor(t), 0), ARC_X.length - 2);
  return ARC_X[i]! + (ARC_X[i + 1]! - ARC_X[i]!) * (t - i);
}

/** The list's window in y, from under the banner to a strip of the sixth row. A key fades out over `fade` px inside
 *  either end: RectMask2D's softness 48 ramps the alpha over half of it, 24 game px, 12 here. */
export const LIST = { top: -152, bottom: 220, fade: 12 } as const;

/** A right-hand key at 64 px (the game's 143 × 0.4165 = 59.6, enlarged so an 11px four-character name
 *  clears the rim); the two of a row 4 px apart, so their faces stand as far apart across as the rows do down. `wide` is its
 *  width for English and Japanese names, whose longest words need more than 64 less 8 a side. */
export const KEY = { w: 64, h: 64, gap: 4, wide: 80 } as const;

/** Where a left key's plate shows past its face (6 px under it): past its right edge by 5 % of its width and its bottom by 8 %
 *  of its height on screen, as on the game's main menu. */
export const KEY_SHIFT = [5.5, 4.3] as const;
/** A right-hand key's: past its left edge by 12 % and its bottom by 13 %. */
export const LIST_SHIFT = [-8.7, 6.1] as const;

/** Key `i` of the list scrolled `s` px, `w` wide: its box, and its row centre's y. A wider row grows outward: its inner
 *  edge stays where the square keys' is. */
export function listKey(i: number, s: number, w: number = KEY.w): { box: Box; y: number } {
  const y = ROW.y0 + ROW.pitch * Math.floor(i / 2) - s;
  const dx = (w + KEY.gap) / 2;
  return { box: box(arcX(y) + w - KEY.w + (i % 2 === 0 ? -dx : dx), y, w, KEY.h), y };
}

/** How far a list of `n` keys scrolls: until its last row clears the bottom fade. */
export function listMax(n: number): number {
  const last = ROW.y0 + ROW.pitch * (Math.ceil(n / 2) - 1);
  return Math.max(0, last + KEY.h / 2 - (LIST.bottom - LIST.fade));
}

/** The two deco lines (387×30 at half size): fixed over and under the list, off the column's arc as in the game. */
export const LIST_LINES = [box(arcX(LIST.top + 5) + 47, LIST.top + 5, 194, 15), box(arcX(LIST.bottom + 10) + 7, LIST.bottom + 10, 194, 15)] as const;

/** The top left keys, 54 px apart: settings, 公告, 信箱. */
export const TOP_ICONS = [box(-326, -222, 52, 48), box(-272, -222, 52, 48), box(-218, -222, 52, 48)] as const;

export const STATUS: Box = box(0, -256, 316, 22);

/** Top_RightNode: the clock strip, top right, left of the close key; as wide as the time and the longest date. */
export const COUNTERS: Box = box(312, -240, 204, 30);

/** The key that closes the window, top right. */
export const CLOSE: Box = box(446, -240, 32, 32);

/** The news banner over the right-hand keys. */
export const BANNER: Box = box(318, -182, 236, 60);

export const CARD: Box = box(-272, 180, 224, 76);

export const QUIT: Box = box(-406, 180, 32, 32);

/** The bottom bar's two slots, one the other's mirror, at 1.078 × half size, either side of straight down, 4 px
 *  below the game's place and still clear of the bottom triangle. The content sits by the inner edge, its ink centred in the
 *  key's box as the tipped watch draws it (each slot's tip differs, hence two heights). */
export const BAR_SLOTS = [sprite(SLOT_L, -77.4, 204, 148.8, 55, [0.68, 0.569]), sprite(SLOT_R, 75.2, 204, 148.8, 55, [0.32, 0.5315])] as const;
/** The glow under both slots. */
export const BAR: Box = box(0, 206, 360, 70);

/** The bloom behind the left and right key columns. */
export const GLOWS = [box(-333.5, -30, 203, 424), box(345, -4, 237, 458)] as const;

/** The tick blocks (126.5×206.5) on the inner ring: centre and the flattened 2D transform. */
export const TICKS: ReadonlyArray<{ x: number; y: number; m: string; fill?: 'top' | 'bottom'; amount?: number }> = [
  { x: -203.3, y: -106.1, m: '0.516,-0.011,0.011,0.516' },
  { x: -230.3, y: 19.5, m: '0.425,-0.294,0.294,0.424' },
  { x: -184.5, y: 135.6, m: '0.188,-0.481,0.481,0.188', fill: 'top', amount: 0.459 },
  { x: 206.5, y: -98.7, m: '-0.276,0.436,-0.436,-0.276' },
  { x: 231.3, y: 30.2, m: '-0.468,0.218,-0.218,-0.467' },
  { x: 191.6, y: 140.1, m: '-0.515,-0.035,0.035,-0.514', fill: 'bottom', amount: 0.758 },
];

/** The triangles: centre and angle of each. */
export const TRIANGLES: ReadonlyArray<[number, number, number]> = [
  [-24.6, -255.3, -9.2],
  [208.8, -148.9, 50.7],
  [233.4, 106.4, 110.7],
  [24.6, 255.3, 170.8],
  [-208.8, 148.9, -129.2],
  [-233.4, -106.4, -69.3],
];

/** The six points on the outer ring. */
export const RING_DOTS: ReadonlyArray<[number, number]> = [
  [347.8, 215.1],
  [-363.7, 187],
  [-408.9, -6.5],
  [409.1, -6.5],
  [-226.6, -340.8],
  [236.5, -333.9],
];

/** The crosses: [x, y, alpha]. */
export const CROSSES: ReadonlyArray<[number, number, number]> = [-151.5, -115.5, 44, 80, 221, 257].flatMap((y, i): Array<[number, number, number]> => [
  [-227, y, i % 2 === 0 ? 1 : 0.5],
  [236.5, y - 2.5, i % 2 === 0 ? 1 : 0.5],
]);

/** The line bundles from the ring out to a key, the player card and the banner: the ring end, the angle on screen, the length
 *  and whether the far end lies to the right. The game's angles; the ends of the left keys', the banner's and all lengths
 *  follow our keys, which stand 40 px higher than the game's. */
export const TECHLINES: ReadonlyArray<{ x: number; y: number; angle: number; length: number; right?: true; yellow?: true }> = [
  { x: -181, y: -138, angle: 22.6, length: 90 },
  { x: -224, y: -54, angle: 2.1, length: 76 },
  { x: -230.3, y: 9, angle: -4.8, length: 72 },
  { x: -212, y: 82, angle: -4.8, length: 72 },
  { x: -106.6, y: 203.8, angle: -0.8, length: 100, yellow: true },
  { x: 201.5, y: -128.5, angle: -32.9, length: 76, right: true, yellow: true },
];
