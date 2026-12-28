// Where the renderer draws her table in the overlay's page, from the row of her cards (`cards.onSeat`). The camera is fixed, so the
// table keeps one size and place against that row, wherever she sits at it (the row's middle is on the table's middle). The
// width is measured on the renderer's frames at 1920 × 1050.
import type { CSSProperties } from 'react';
import type { CardsSeat } from '../../../bridge';

/** The width of the row of her cards and of the page at the measure, in units of the HUD. */
const ROW = 424;
const PAGE = 1920;
/** The user's cards show from this far under the middle of hers, with FAN_MIN to FAN_MAX units of them over the page's bottom. */
const FAN_GAP = 16;
const FAN_MIN = 104;
const FAN_MAX = 150;

/** `--t` the page's px per design px, less where the camera shows only the table's middle, `--mid` the table's middle, `--hand` the middle of the row of her cards, `--fan` the top of
 *  the user's. */
export function tableStyle({ hand }: CardsSeat, page: { width: number; height: number }): CSSProperties {
  const unit = Math.min(hand.width / ROW, page.width / PAGE), y = hand.y + hand.height / 2;
  return { '--t': `${unit}px`, '--mid': `${hand.x + hand.width / 2}px`, '--hand': `${y}px`,
    '--fan': `${Math.min(Math.max(y + FAN_GAP * unit, page.height - FAN_MAX * unit), page.height - FAN_MIN * unit)}px` } as CSSProperties;
}
