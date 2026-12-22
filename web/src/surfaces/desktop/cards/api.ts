import { get, post } from '../../../bridge/agentd';

/** play/blackjack.py: the two sides at the table. */
export type Who = 'user' | 'character';
export type Suit = 'spades' | 'hearts' | 'diamonds' | 'clubs';
export type Action = 'hit' | 'stand' | 'advance';
/** A card's enhance: any suit, gold when drawn, may be thrown away when drawn, a higher cap when drawn. */
export type Enh = 'colorful' | 'gold' | 'rewind' | 'kingdom';

/** blackjack.py `_card`: rank 1 (ace) to 13 (king). */
export interface WireCard {
  rank: number;
  suit: Suit;
  face_up: boolean;
  enh?: Enh | null;
  /** The card leaves the deck at the round's end. */
  temp?: boolean;
}

export interface WireSide {
  hand: WireCard[];
  /** An ace counts 11 while that keeps the hand at or under score_cap. */
  points: number;
  /** This side's cap this round. */
  score_cap: number;
  busted: boolean;
  stood: boolean;
  hp: number;
  /** HP the settled round took; 0 while a round plays. */
  hp_lost: number;
  deck_count: number;
  gold: number;
  /** Added to the points at the settle when the side did not bust. */
  extra_points: number;
  /** The cap that lasts from round to round. */
  base_cap: number;
  /** The extra points that last from round to round. */
  base_extra: number;
  /** The user's last choice ran out of time this round. */
  timed_out: boolean;
  /** Relic ids in slot order, the ones that take no slot included. */
  relics: string[];
  /** Relics that take a slot. */
  relics_used: number;
  relic_slots: number;
  /** Relic ids that take no slot. */
  slotless_relics: string[];
  /** Every card of the side's deck (public). */
  deck: WireCard[];
  /** Done shopping. */
  ready: boolean;
  /** The chance in % that the next card busts, from the cards left, the points and the cap; relics and enhances are not
   *  counted. */
  bust_pct: number;
  /** What the draw key's tip shows: the bust chance, no cards left, or the hand at its cap. */
  pick_tip: PickTip;
  /** The cards left in the deck, sorted. */
  remaining: WireCard[];
}

export type PickTip = 'bust' | 'no_cards' | 'full';

/** What a relic did, by type; `value` a number for the counted ones (cap, points, extra, gold, hp), else the card as it is
 *  after the effect. */
export interface WireEffect {
  type: 'cap' | 'points' | 'extra' | 'gold' | 'hp' | 'rank' | 'suit' | 'enh' | 'delete' | 'discard' | 'gain' | 'copy';
  value?: number | WireCard | null;
}

/** What the last step did, in order: game_start, round_start, draw (from the side's own deck; `forced` at a round's start),
 *  stand (`timeout` when the user's time ran out), bust, twenty_one, round_end (`hp_loss` per side that lost HP), game_end;
 *  gold, relic, shop_start, buy, refresh, ready, shop_end, card_change. */
export interface WireEvent {
  type: string;
  side?: Who;
  card?: WireCard;
  forced?: boolean;
  timeout?: boolean;
  dealer?: Who;
  winner?: Who | null;
  hp_loss?: Partial<Record<Who, number>>;
  /** gold */
  delta?: number;
  reason?: string;
  /** relic */
  relic?: string;
  effects?: WireEffect[];
  /** buy */
  slot?: number;
  id?: string;
  /** refresh */
  cost?: number;
}

/** A shelf slot: `price` what it costs now, `full_price` without a discount; `full` a relic that needs a slot the user does
 *  not have. */
export interface WireSlot {
  kind: 'relic' | 'pack' | 'change';
  /** Null when the relic pool had nothing left for the slot, which then comes sold. */
  id: string | null;
  price: number;
  full_price: number;
  locked: boolean;
  sold: boolean;
  full: boolean;
}

/** What a card change can do to the chosen card. */
export type ChangeOption = { type: 'enh'; value: Enh } | { type: 'suit'; value: Suit } | { type: 'rank'; value: number } | { type: 'delete' };

/** A choice agentd waits for: a card pack (pick 1 of 3 or none), a card change (one of `cards`, deck indexes, and one of
 *  `options`), a relic's suit, a look at 3 cards to draw 1 (play), keep or throw away a drawn rewind card (play). */
export type WirePending =
  | { kind: 'pack'; offer: WireCard[] }
  | { kind: 'change'; change: string; cards: number[]; options: ChangeOption[] }
  | { kind: 'suit'; relic: string; counts: Partial<Record<Suit, number>>; last: Suit | null }
  | { kind: 'peek'; offer: WireCard[] }
  | { kind: 'rewind'; card: WireCard };

interface WireShop {
  slots: WireSlot[];
  refresh_cost: number;
  pending?: WirePending | null;
}

/** play/table.py's body: blackjack.py `Game.snapshot()` and the seconds left of the user's choice, of a settled round's summary
 *  and of the shop. */
export interface WireGame {
  round: number;
  turn: number;
  phase: 'play' | 'round_over' | 'shop' | 'game_over';
  /** Whose reveal comes first this round; it moves on each round. */
  dealer: Who;
  to_move: Who | null;
  legal_actions: Action[];
  /** The seconds a choice waits before the user stands. */
  choice_s: number;
  /** Seconds left of the user's choice when agentd answered; null while the user does not choose. */
  choice_left_s: number | null;
  max_hp: number;
  hp_at_stake: number;
  sides: Record<Who, WireSide>;
  round_winner: Who | null;
  winner: Who | null;
  events: WireEvent[];
  turn_limit?: number;
  shop_s?: number;
  /** Seconds left of the settled round's summary when agentd answered, which then opens the shop or, after the game's last
   *  round, its result; null while no summary is up. */
  settle_left_s?: number | null;
  /** The summary's last seconds, which it counts down. */
  settle_count_s?: number;
  /** Seconds left of the shop when agentd answered; null outside it. */
  shop_left_s?: number | null;
  /** The user's shelf in the shop phase. */
  shop?: WireShop | null;
  /** The user's open choice; null when nothing waits. */
  pending?: WirePending | null;
}

/** Every /play/blackjack reply: the game, or null without one. */
export interface WireTable {
  game: WireGame | null;
}

/** The answer to a pending choice: an offer's index (null skips a pack), a suit, keep or discard, a card change's deck index and
 *  option index (null changes nothing). */
export type Choice = number | Suit | 'keep' | 'discard' | { card: number; option: number } | null;

export type ShopAction = { action: 'buy' | 'lock'; slot: number } | { action: 'refresh' | 'finish' } | { action: 'pick'; choice: Choice };

/** The /feed event agentd sends after each step of the game, its own (a choice timed out, her lone turn) included. */
export const TABLE_EVENT = 'blackjack';

export const readTable = () => get<WireTable>('/play/blackjack');
export const startGame = () => post<WireTable>('/play/blackjack/start');
export const actOn = (action: Action) => post<WireTable>('/play/blackjack/act', { action });
export const leaveGame = () => post<WireTable>('/play/blackjack/leave');
/** The shop's steps and the answer to a pending choice, in the shop and during play. */
export const shopOn = (body: ShopAction) => post<WireTable>('/play/blackjack/shop', body);
