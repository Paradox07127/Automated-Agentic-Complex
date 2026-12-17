// `cards.*`: 桌面打牌's page, the user's hand and the keys over the table the renderer draws with her sitting opposite.
import type { Rect, Unsubscribe } from './protocol';

/** Where the renderer draws her, in the page (CSS px, top-left origin). */
export interface CardsSeat {
  /** Her head; her HP stands over it. */
  head: Rect;
  /** Her cards on the table; her points stand under them. */
  hand: Rect;
}

export type CardSuit = 'spades' | 'hearts' | 'diamonds' | 'clubs';

/** The game's 2D cards from the table room's package, each image a URL. A face is `face`, then the card's `suit` image, then its
 *  `rank` image's alpha in `rankColor`; a back is `back`. */
export interface CardFaces {
  /** The game's card in px: cards are drawn in this proportion. */
  size: [number, number];
  face: string;
  back: string;
  /** By rank, '1' to '13'. */
  rank: Record<string, string>;
  /** By suit, then rank. */
  suit: Record<CardSuit, Record<string, string>>;
  /** By suit: RGBA, 0 to 1. */
  rankColor: Record<CardSuit, [number, number, number, number]>;
  /** An enhanced card's look, by enhance, for the enhances the package has. */
  enh?: Partial<Record<CardEnh, CardStyle>>;
  /** The package's shop catalogue (shop/catalogue.json); none without one. */
  shop?: ShopArt;
}

export type CardEnh = 'colorful' | 'gold' | 'rewind' | 'kingdom';

/** An enhanced card: `face` in place of the plain face, multiplied by `tint` (RGBA, 0 to 1), and its own back. */
export interface CardStyle {
  face: string;
  back: string;
  tint: [number, number, number, number];
}

/** The game's name, description and icon (a URL, or null) for one of agentd's ids. */
export interface ShopEntry {
  name: string;
  desc: string;
  icon: string | null;
}

export interface ShopArt {
  /** By relic id; `extra` takes no relic slot. */
  relics: Record<string, ShopEntry & { extra: boolean }>;
  /** Card packs and card changes by their shop id. */
  goods: Record<string, ShopEntry>;
  enhances: Partial<Record<CardEnh, ShopEntry>>;
  /** Icon URL by the type of a relic's effect. */
  effects: Record<string, string>;
  /** The line under a relic's name when it fires; null for none. */
  report: string | null;
}

export interface CardsOps {
  /** Her seat, again whenever it moves; nothing comes before the renderer places her. */
  onSeat(cb: (s: CardsSeat) => void): Unsubscribe;
  /** The game's card art once the table room is open; nothing for a package without it. */
  onFaces(cb: (f: CardFaces) => void): Unsubscribe;
}
