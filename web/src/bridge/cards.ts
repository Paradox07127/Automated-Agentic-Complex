// `cards.*`: 桌面打牌's page, the user's hand and the keys over the table the renderer draws with her sitting opposite.
import type { Rect, Unsubscribe } from './protocol';

/** Where the renderer draws her, in the page (CSS px, top-left origin). */
export interface CardsSeat {
  /** Her head; her HP stands over it. */
  head: Rect;
  /** Her cards on the table; her points stand under them. */
  hand: Rect;
}

export interface CardsOps {
  /** Her seat, again whenever it moves; nothing comes before the renderer places her. */
  onSeat(cb: (s: CardsSeat) => void): Unsubscribe;
}
