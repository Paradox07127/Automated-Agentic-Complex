import { useRef } from 'react';

/** The card's standard width, and its side padding: a final text that fits one row of 288 px gets its own width, 120 at least. */
export const CARD_W = 320;
const CARD_PAD_X = 16;
const CARD_MIN_W = 120;
/** With a time in the kind row, its word and time need this much. */
const CARD_MIN_W_TIMED = 160;
const BODY_FONT = '15px "HarmonyOS Sans SC", "PingFang SC", system-ui, sans-serif';

/** The one canvas context every text is measured on; undefined until the first. */
let measurer: CanvasRenderingContext2D | null | undefined;
const measuring = () => (measurer === undefined ? (measurer = document.createElement('canvas').getContext('2d')) : measurer);

/** The width is taken once per text: a final text on one row of 288 px gets its own, anything else 320; what joins it later
 *  (a side answer under her line) widens it. `wide` keeps the standard width whatever the text. */
export function useCardWidth(said: boolean, textKey: string, text: string, wide: boolean, timed: boolean): number {
  const tier = useRef({ key: '', width: CARD_W });
  if (said && (tier.current.key !== textKey || (wide && tier.current.width < CARD_W))) {
    let width = CARD_W;
    const ctx = wide || text.includes('\n') ? null : measuring();
    if (ctx) {
      ctx.font = BODY_FONT;
      // 2 px over: the page draws a run a fraction wider than canvas measures it, and a 1 px short box wraps the last word.
      const w = Math.ceil(ctx.measureText(text).width) + 2;
      if (w <= CARD_W - 2 * CARD_PAD_X) width = Math.max(timed ? CARD_MIN_W_TIMED : CARD_MIN_W, w + 2 * CARD_PAD_X);
    }
    tier.current = { key: textKey, width };
  }
  return tier.current.width;
}
