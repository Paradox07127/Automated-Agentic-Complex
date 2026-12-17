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
  /** An ace counts 11 while that keeps the hand at or under score_cap. */
  points: number;
  /** This side's own cap. */
  score_cap: number;
  busted: boolean;
  stood: boolean;
  hp: number;
  /** HP the settled round took; 0 while a round plays. */
  hp_lost: number;
  deck_count: number;
}

/** What the last step did, in order: game_start, round_start, draw (from the side's own deck; `forced` at a round's start),
 *  stand (`timeout` when the user's time ran out), bust, twenty_one, round_end (`hp_loss` per side that lost HP), game_end. */
export interface WireEvent {
  type: string;
  side?: Who;
  card?: WireCard;
  forced?: boolean;
  timeout?: boolean;
  dealer?: Who;
  winner?: Who | null;
  hp_loss?: Partial<Record<Who, number>>;
}

/** play/table.py's body: blackjack.py `Game.snapshot()` and the seconds left of the user's choice. */
export interface WireGame {
  round: number;
  turn: number;
  phase: 'play' | 'round_over' | 'game_over';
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
}

/** Every /play/blackjack reply: the game, or null without one. */
export interface WireTable {
  game: WireGame | null;
}

/** The /feed event agentd sends after each step of the game, its own (a choice timed out, her lone turn) included. */
export const TABLE_EVENT = 'blackjack';

export const readTable = () => get<WireTable>('/play/blackjack');
export const startGame = () => post<WireTable>('/play/blackjack/start');
export const actOn = (action: Action) => post<WireTable>('/play/blackjack/act', { action });
export const leaveGame = () => post<WireTable>('/play/blackjack/leave');
