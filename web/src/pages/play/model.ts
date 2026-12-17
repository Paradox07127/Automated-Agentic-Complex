// What the table shows for a snapshot: the phase, the keys and whether each can be pressed, each side's marks and hit points.
import type { Action, WireCard, WireGame, Who } from './api';

/** none: no game; turn: the user picks; wait: only the character still draws; round: a round is settled; over: the game is over. */
export type Phase = 'none' | 'turn' | 'wait' | 'round' | 'over';

/** A key at the table and the request it sends: an action of the game, or start / leave. */
export type Key = 'start' | 'hit' | 'stand' | 'advance' | 'next' | 'again';

export interface KeyView {
  key: Key;
  /** Whether the snapshot's legal_actions allow it (start and again always can). */
  enabled: boolean;
}

export type Mark = 'bust' | 'twentyOne' | 'stood';

export interface SideView {
  who: Who;
  cards: WireCard[];
  /** How many of the last cards the last step drew. */
  fresh: number;
  points: number;
  /** This side's own cap. */
  cap: number;
  hp: number;
  /** Cells that go if this side loses the round being played. */
  atStake: number;
  /** Cells the settled round took. */
  lost: number;
  marks: Mark[];
  /** This side reveals first this round. */
  dealer: boolean;
}

export type Status = 'none' | 'turn' | 'wait' | 'timedOut' | 'roundWon' | 'roundLost' | 'roundTie' | 'roundBothLost' | 'gameWon' | 'gameLost' | 'gameTie';

export interface TableView {
  phase: Phase;
  round: number;
  stake: number;
  maxHp: number;
  status: Status;
  /** HP the loser of the settled round lost (round and over). */
  loss: number;
  /** The keys in their order; the first is the main one. */
  keys: KeyView[];
  /** 结束这一局 is offered. */
  leave: boolean;
  sides: Record<Who, SideView> | null;
}

/** Each key's request: a game action, or null for start / again (start) and for none. */
export const ACTION_OF: Readonly<Record<Key, Action | null>> = { start: null, hit: 'hit', stand: 'stand', advance: 'advance', next: 'advance', again: null };

function phaseOf(game: WireGame): Phase {
  if (game.phase === 'game_over') return 'over';
  if (game.phase === 'round_over') return 'round';
  return game.legal_actions.includes('hit') || game.legal_actions.includes('stand') ? 'turn' : 'wait';
}

function side(game: WireGame, who: Who, phase: Phase): SideView {
  const s = game.sides[who];
  const marks: Mark[] = [];
  if (s.busted) marks.push('bust');
  else if (s.points === s.score_cap) marks.push('twentyOne');
  else if (s.stood) marks.push('stood');
  return {
    who,
    cards: s.hand,
    fresh: Math.min(s.hand.length, game.events.filter((e) => e.type === 'draw' && e.side === who).length),
    points: s.points,
    cap: s.score_cap,
    hp: s.hp,
    atStake: phase === 'turn' || phase === 'wait' ? Math.min(game.hp_at_stake, s.hp) : 0,
    lost: phase === 'round' || phase === 'over' ? s.hp_lost : 0,
    marks,
    dealer: game.dealer === who,
  };
}

function statusOf(game: WireGame, phase: Phase): Status {
  if (phase === 'turn') return 'turn';
  if (phase === 'wait') return game.events.some((e) => e.type === 'stand' && e.side === 'user' && e.timeout) ? 'timedOut' : 'wait';
  if (phase === 'over') return game.winner === 'user' ? 'gameWon' : game.winner === 'character' ? 'gameLost' : 'gameTie';
  if (game.round_winner === 'user') return 'roundWon';
  if (game.round_winner === 'character') return 'roundLost';
  return game.sides.user.hp_lost > 0 ? 'roundBothLost' : 'roundTie';
}

export function tableView(game: WireGame | null): TableView {
  if (!game)
    return { phase: 'none', round: 0, stake: 0, maxHp: 10, status: 'none', loss: 0, keys: [{ key: 'start', enabled: true }], leave: false, sides: null };
  const phase = phaseOf(game);
  const legal = (a: Action) => game.legal_actions.includes(a);
  const keys: KeyView[] =
    phase === 'turn' ? [{ key: 'hit', enabled: legal('hit') }, { key: 'stand', enabled: legal('stand') }]
    : phase === 'wait' ? [{ key: 'advance', enabled: legal('advance') }]
    : phase === 'round' ? [{ key: 'next', enabled: legal('advance') }]
    : [{ key: 'again', enabled: true }];
  return {
    phase,
    round: game.round,
    stake: game.hp_at_stake,
    maxHp: game.max_hp,
    status: statusOf(game, phase),
    loss: Math.max(game.sides.user.hp_lost, game.sides.character.hp_lost),
    keys,
    leave: phase !== 'over',
    sides: { character: side(game, 'character', phase), user: side(game, 'user', phase) },
  };
}
