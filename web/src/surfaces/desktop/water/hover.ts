// Where the spray drone hovers for the pointer, in page points.
import { clamp } from '../../../../../protocol/ui-bridge/values.mts';

export interface Aim { x: number; y: number }
export type Side = 'left' | 'right';

/** Metres from the pointer to the drone, across and up, and from its middle to its outside. */
const ACROSS = 0.95, UP = 0.62, EDGE = 0.36;
/** Metres of room the other side must have over its own: without them it swings at every step round the middle of a narrow page. */
const MORE = 0.4;

/** The drone's side of the pointer, `side` as long as it has room there. */
export function hoverSide(aim: Aim, side: Side, metre: number, width: number): Side {
  const room = { left: aim.x, right: width - aim.x }, other = side === 'left' ? 'right' : 'left';
  return room[side] < (ACROSS + EDGE) * metre && room[other] > room[side] + MORE * metre ? other : side;
}

/** Over the pointer and to its side, the whole of it on the page; `near`: the share of the way it keeps while it sprays. */
export function hoverPlace(aim: Aim, side: Side, metre: number, near: number, page: { width: number; height: number }): Aim {
  const edge = EDGE * metre;
  return {
    x: clamp(aim.x + (side === 'right' ? 1 : -1) * ACROSS * metre * near, edge, page.width - edge),
    y: clamp(aim.y - UP * metre * near, edge, page.height - edge),
  };
}
