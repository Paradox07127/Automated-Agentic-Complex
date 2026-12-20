// Where the renderer draws her table in the overlay's page, from her seat (`cards.onSeat`). The camera is fixed, so the table
// keeps one size and place against her head box (0.24 m across whatever the cards' size) and the middle of her cards (the
// table's middle at her rim). The numbers are measured on the renderer's frames at 1920 × 1050, where her head box is 136 px.
import type { CardsSeat } from '../../../bridge';

/** Her head box's width at the measure: one unit of the HUD. */
const HEAD = 136;
/** From the middle of her cards, in units: the table's top (the wings by her) and its rim at her. */
const TOP = 48;
const RIM = 29;
/** The table's half width at its rim, in units, and how much wider each side grows per px further down. */
const RIM_HALF = 572.5;
const SLOPE = 1.21;
/** The user's cards show from this far under the middle of hers, and at most FAN_MIN units of them peek over the page's
 *  bottom. */
const FAN_GAP = 16;
const FAN_MIN = 150;

/** The table as far as the page shows it (page px, top-left origin): `left`, `top`, `width`, down to the page's bottom. In
 *  it, from its top left: `mid` the table's middle, `fan` the top of the user's cards, `hand` the middle of her cards, `herX`
 *  and `herY` the right middle of her head. `unit` is the HUD's px per design px. */
export interface TableBox {
  unit: number;
  left: number;
  top: number;
  width: number;
  mid: number;
  fan: number;
  hand: number;
  herX: number;
  herY: number;
}

export function tableOf(seat: CardsSeat, page: { width: number; height: number }): TableBox {
  const unit = seat.head.width / HEAD;
  const cx = seat.hand.x + seat.hand.width / 2, cy = seat.hand.y + seat.hand.height / 2;
  const top = cy - TOP * unit;
  const half = RIM_HALF * unit + (page.height - (cy - RIM * unit)) * SLOPE;
  const left = Math.max(0, cx - half), right = Math.min(page.width, cx + half);
  return {
    unit,
    left,
    top,
    width: right - left,
    mid: cx - left,
    fan: Math.max(cy + FAN_GAP * unit, page.height - FAN_MIN * unit) - top,
    hand: cy - top,
    herX: seat.head.x + seat.head.width - left,
    herY: seat.head.y + seat.head.height / 2 - top,
  };
}
