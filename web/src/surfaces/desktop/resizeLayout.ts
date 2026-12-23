// Where the desktop overlays put their card, in page points, y down from the top-left of her screen's visible frame.
import { clamp } from '../../../../protocol/ui-bridge/values.mts';
import type { Region } from '../../bridge';

type Size = { width: number; height: number };

/** The corner brackets stand this far off her frame. */
export const BRACKET_OUTSET = 8;
/** The panel to her frame, over the brackets. */
const PANEL_GAP = BRACKET_OUTSET + 16;
/** The panel to the page's edges. */
const PAGE_INSET = 12;

/** The panel beside her: at her right when it fits there, else at her left, else above her head. When none fits it takes the
 *  roomier side, over her. */
export function panelBeside(figure: Region, page: Size, panel: Size): { x: number; y: number; side: 'right' | 'left' | 'top' } {
  const maxX = page.width - PAGE_INSET - panel.width;
  const y = clamp(figure.y + figure.height / 2 - panel.height / 2, PAGE_INSET, page.height - PAGE_INSET - panel.height);
  const right = figure.x + figure.width + PANEL_GAP;
  const left = figure.x - PANEL_GAP - panel.width;
  const top = figure.y - PANEL_GAP - panel.height;
  if (right <= maxX) return { x: right, y, side: 'right' };
  if (left >= PAGE_INSET) return { x: left, y, side: 'left' };
  if (top >= PAGE_INSET) return { x: clamp(figure.x + figure.width / 2 - panel.width / 2, PAGE_INSET, maxX), y: top, side: 'top' };
  return page.width - right >= figure.x - BRACKET_OUTSET ? { x: clamp(right, PAGE_INSET, maxX), y, side: 'right' } : { x: clamp(left, PAGE_INSET, maxX), y, side: 'left' };
}

/** Centred under `anchor` `gap` below it; at `flipTop` when the page ends first; kept `edge` inside the page. */
export function placeUnder(anchor: Region, w: number, h: number, { gap, edge, flipTop }: { gap: number; edge: number; flipTop: number }) {
  const under = anchor.y + anchor.height + gap, maxTop = window.innerHeight - h - edge;
  return {
    left: clamp(anchor.x + anchor.width / 2 - w / 2, edge, window.innerWidth - w - edge),
    top: clamp(under > maxTop ? flipTop : under, edge, maxTop),
  };
}
