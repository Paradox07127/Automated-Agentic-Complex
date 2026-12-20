// The 调整大小 and 调整镜头 overlays' layout in page points, y down from the top-left of her screen's visible frame.
import type { Region } from '../../bridge';

type Size = { width: number; height: number };

/** The corners of her frame that carry a bracket. */
export type Corner = 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

export const CORNERS: readonly Corner[] = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];

/** The corner brackets stand this far off the frame. */
export const BRACKET_OUTSET = 8;
/** The panel to her bracketed frame. */
const PANEL_GAP = 16;
/** The panel to the page's edges. */
const PAGE_INSET = 12;

export const isRight = (c: Corner) => c === 'topRight' || c === 'bottomRight';
export const isTop = (c: Corner) => c === 'topLeft' || c === 'topRight';

export type PanelSide = 'right' | 'left' | 'top';

/** The panel beside her: at her right when it fits there, else at her left, else above her head; at a side it is centred
 *  on her height, above her on her width, kept inside the page. When none fits it takes the roomier side, over her. */
export function panelBeside(figure: Region, page: Size, panel: Size): Region & { side: PanelSide } {
  const zone = { x: figure.x - BRACKET_OUTSET, y: figure.y - BRACKET_OUTSET, width: figure.width + 2 * BRACKET_OUTSET,
    height: figure.height + 2 * BRACKET_OUTSET };
  const inX = (x: number) => Math.max(Math.min(x, page.width - PAGE_INSET - panel.width), PAGE_INSET);
  const inY = (y: number) => Math.max(Math.min(y, page.height - PAGE_INSET - panel.height), PAGE_INSET);
  const besideY = inY(figure.y + figure.height / 2 - panel.height / 2);
  const right = zone.x + zone.width + PANEL_GAP;
  const left = zone.x - PANEL_GAP - panel.width;
  const top = zone.y - PANEL_GAP - panel.height;
  if (right + panel.width <= page.width - PAGE_INSET) return { x: right, y: besideY, ...panel, side: 'right' };
  if (left >= PAGE_INSET) return { x: left, y: besideY, ...panel, side: 'left' };
  if (top >= PAGE_INSET) return { x: inX(figure.x + figure.width / 2 - panel.width / 2), y: top, ...panel, side: 'top' };
  return page.width - right >= zone.x ? { x: inX(right), y: besideY, ...panel, side: 'right' } : { x: inX(left), y: besideY, ...panel, side: 'left' };
}

/** The marked sizes over the 大小 slider, in percent. */
export const SIZE_STOPS: readonly number[] = [75, 100, 125, 150];
/** A dragged size this near a mark, in percent, lands on it. */
const SNAP_WITHIN = 3;

/** `percent` on the nearest of `stops` when it is within SNAP_WITHIN of it, else as it is. */
export function snapPercent(percent: number, stops: readonly number[]): number {
  const near = stops.reduce<number | null>((best, s) => (best === null || Math.abs(s - percent) < Math.abs(best - percent) ? s : best), null);
  return near !== null && Math.abs(near - percent) <= SNAP_WITHIN ? near : percent;
}

/** Centred under `anchor` `gap` below it; at `flipTop` when the page ends first; kept `edge` inside the page. */
export function placeUnder(anchor: Region, w: number, h: number, { gap, edge, flipTop }: { gap: number; edge: number; flipTop: number }) {
  let top = anchor.y + anchor.height + gap;
  if (top + h > window.innerHeight - edge) top = flipTop;
  return {
    left: Math.min(Math.max(anchor.x + anchor.width / 2 - w / 2, edge), window.innerWidth - w - edge),
    top: Math.min(Math.max(top, edge), window.innerHeight - h - edge),
  };
}
