// `cards.*`: 桌面打牌's page, the user's hand and the keys over the table the renderer draws with her sitting opposite.
import type { CardsSeat } from '../../../protocol/ui-bridge/desktop.mts';
import type { Unsubscribe } from './protocol';

export type { CardsSeat };

export type CardSuit = 'spades' | 'hearts' | 'diamonds' | 'clubs';

/** The game's 2D cards from the app's game UI art (cards/gameUi.ts), each image a URL. A face is `face`, then the card's `suit`
 *  image, then its `rank` image's alpha in `rankColor`; a back is `back`. */
export interface CardFaces {
  /** The game's card in px: cards are drawn in this proportion. */
  size: [number, number];
  face: string;
  back: string;
  /** By rank, '1' to '13'. */
  rank: Record<string, string>;
  /** By suit, then rank. */
  suit: Record<CardSuit, Record<string, string>>;
  /** The jokers: the `rank` image they share, and each one's own in the suit's place. The big one takes the red `rankColor`. */
  joker: Record<'rank' | 'little' | 'big', string>;
  /** By suit: RGBA, 0 to 1. */
  rankColor: Record<CardSuit, [number, number, number, number]>;
  /** An enhanced card's look, by enhance, for the enhances the art has. */
  enh: Partial<Record<CardEnh, CardStyle>>;
  /** The shop's catalogue (shop/catalogue.json). */
  shop: ShopArt;
}

export type CardEnh = 'colorful' | 'gold' | 'rewind' | 'kingdom';

/** An enhanced card: `face` in place of the plain face, multiplied by `tint` (RGBA, 0 to 1), and its own back; `rainbow` where the
 *  style's material draws the game's rainbow layer over the card. */
export interface CardStyle {
  face: string;
  back: string;
  tint: [number, number, number, number];
  rainbow?: CardRainbow;
  parallax?: { front: CardParallax; back: CardParallax };
}

/** The game's rainbow layer (_PLAYINGCARD_RAINBOW) of a style's 2D material; colours are sRGB, 0 to 1. */
export interface CardRainbow {
  /** _RainbowLUT: the colour strip, a URL. */
  lut: string;
  /** _RainbowNoise: the noise whose red picks the place on the strip, a URL; null for none. */
  noise: string | null;
  /** _RainbowLUT's scale and offset: [sx, sy, ox, oy]. */
  lutST: [number, number, number, number];
  /** _RainbowNoise's scale and offset: [sx, sy, ox, oy]. */
  noiseST: [number, number, number, number];
  /** _RainbowIntensity. */
  intensity: number;
  /** _RainbowTint, RGB. */
  tint: [number, number, number];
  /** _RainbowLutFlowSpeed: strip lengths per second the colours run by. */
  flow: number;
  /** _RainbowAffectBaseColor: how far the rainbow replaces the card's colour. */
  affectBase: number;
  /** _RainbowAffectEmissive: how much of the rainbow is added over the card. */
  affectEmissive: number;
}

/** The game's parallax layer (_PLAYINGCARD_PARALLAX) of one side's 2D material; the tint is sRGB, 0 to 1. */
export interface CardParallax {
  /** _ParallaxMap: the pattern, a URL; _ParallaxNoiseMap bends where it is read, a URL. */
  map: string;
  noise: string;
  /** Their scale and offset: [sx, sy, ox, oy]. */
  mapST: [number, number, number, number];
  noiseST: [number, number, number, number];
  /** _ParallaxNoiseStrength. */
  strength: number;
  tint: [number, number, number];
  /** _ParallaxSteps, 1 to 5 whole copies. */
  steps: number;
  /** _ParallaxUVScale and _ParallaxColorAtten: each step of depth scales the pattern and its strength by these. */
  uvScale: number;
  atten: number;
  /** _ParallaxLoopSpeed: loops per second. */
  loop: number;
}

/** The game's name, description and icon (a URL, or null) for one of agentd's ids. */
export interface ShopEntry {
  name: string;
  desc: string;
  icon: string | null;
}

export interface ShopArt {
  /** By relic id. */
  relics: Record<string, ShopEntry>;
  /** Card packs and card changes by their shop id. */
  goods: Record<string, ShopEntry>;
  enhances: Partial<Record<CardEnh, ShopEntry>>;
  /** What a card change does, by its option: `suit:hearts`, `rank:1`, `enh:gold`, `delete:delete`. */
  changes: Record<string, ShopEntry>;
  /** Icon URL by the type of a relic's effect. */
  effects: Record<string, string>;
}

export interface CardsOps {
  /** Her seat, again whenever it moves; nothing comes before the renderer places her. */
  onSeat(cb: (s: CardsSeat) => void): Unsubscribe;
}
