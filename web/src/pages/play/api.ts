import { get, post } from '../../bridge/agentd';

/** play/blackjack.py: the two sides at the table. */
export type Who = 'user' | 'character';
export type Suit = 'spades' | 'hearts' | 'diamonds' | 'clubs';
export type Action = 'hit' | 'stand' | 'advance';

/** blackjack.py `_card`: rank 1 (ace) to 13 (king). */
export interface WireCard {
  rank: number;
  suit: Suit;
  face_up: boolean;
}

export interface WireSide {
  hand: WireCard[];
  points: number;
  busted: boolean;
  stood: boolean;
  hp: number;
  deck_count: number;
}

/** What the last step did, in order: game_start, round_start, hit, stand, deal, bust, twenty_one, round_end, game_end. */
export interface WireEvent {
  type: string;
  side?: Who;
  card?: WireCard;
  winner?: Who | null;
  hp_loss?: number;
}

/** blackjack.py `Game.snapshot()`. */
export interface WireGame {
  round: number;
  turn: number;
  phase: 'play' | 'round_over' | 'game_over';
  dealer: Who;
  to_move: Who | null;
  legal_actions: Action[];
  score_cap: number;
  max_hp: number;
  hp_at_stake: number;
  sides: Record<Who, WireSide>;
  round_winner: Who | null;
  winner: Who | null;
  events: WireEvent[];
}

/** Every /play/blackjack reply: the game, or null without one. */
export interface WireTable {
  game: WireGame | null;
}

export const readTable = () => get<WireTable>('/play/blackjack');
export const startGame = () => post<WireTable>('/play/blackjack/start');
export const actOn = (action: Action) => post<WireTable>('/play/blackjack/act', { action });
export const leaveGame = () => post<WireTable>('/play/blackjack/leave');
