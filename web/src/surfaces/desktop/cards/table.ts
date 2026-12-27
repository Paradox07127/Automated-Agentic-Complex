// Where the renderer draws her table in the overlay's page, from her seat (`cards.onSeat`). The camera is fixed, so the table
// keeps one size and place against the row of her cards, wherever she sits at it (the row's middle is on the
// table's middle at her rim). The numbers are measured on the renderer's frames at 1920 × 1050, where the row of her cards is 424 px.
import type { CSSProperties } from 'react';
import type { CardsSeat } from '../../../bridge';

/** The width of the row of her cards at the measure, in units of the HUD. */
const ROW = 424;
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

/** The HUD's place over the table as far as the page shows it: `--t` its px per design px, `--tl`, `--tt` and `--tw` the
 *  table's left, top and width; from there `--mid` the table's middle, `--fan` the top of the user's cards, `--hand` the middle
 *  of hers, `--her-x` and `--her-y` the right middle of her head. */
export function tableStyle({ head, hand }: CardsSeat, page: { width: number; height: number }): CSSProperties {
  const unit = hand.width / ROW;
  const cx = hand.x + hand.width / 2, cy = hand.y + hand.height / 2;
  const top = cy - TOP * unit;
  const half = RIM_HALF * unit + (page.height - (cy - RIM * unit)) * SLOPE;
  const left = Math.max(0, cx - half), right = Math.min(page.width, cx + half);
  return {
    '--t': `${unit}px`, '--tl': `${left}px`, '--tt': `${top}px`, '--tw': `${right - left}px`, '--mid': `${cx - left}px`,
    '--fan': `${Math.max(cy + FAN_GAP * unit, page.height - FAN_MIN * unit) - top}px`, '--hand': `${cy - top}px`,
    '--her-x': `${head.x + head.width - left}px`, '--her-y': `${head.y + head.height / 2 - top}px`,
  } as CSSProperties;
}
