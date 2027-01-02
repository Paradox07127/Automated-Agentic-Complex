// What the table shows for a snapshot: the phase, the keys and whether each can be pressed, each side's mark and hit points.
import type { Action, WireGame, WirePending, WireSide, Who } from './api';

/** none: no game; turn: the user picks; wait: only the character still draws; round: a round is settled; shop: the shop
 *  between rounds; over: the game is over. */
type Phase = 'none' | 'turn' | 'wait' | 'round' | 'shop' | 'over';

/** A key at the table: an action of the game, or one that starts a new one. */
export type Key = 'start' | 'again' | Action;

export interface KeyView {
  key: Key;
  enabled: boolean;
}

export type Mark = 'bust' | 'twentyOne' | 'stood';

export interface SideView extends WireSide {
  who: Who;
  /** How many of the last cards the last step drew. */
  fresh: number;
  /** This round's cap and the points the settle adds when the side does not bust; in the shop the ones that last. */
  cap: number;
  extra: number;
  /** Cells that go if this side loses the round being played. */
  atStake: number;
  /** Cells the settled round took. */
  lost: number;
  mark: Mark | null;
  /** What the settle of the last step brought. */
  goldDelta: number;
  /** The last step was this side's draw, and the points it added. */
  drew: boolean;
  gain: number;
}

type Status =
  | 'none' | 'turn' | 'wait' | 'waitDone' | 'roundWon' | 'roundLost' | 'roundTie' | 'roundBothLost' | 'shop' | 'shopWait' | 'gameWon' | 'gameLost' | 'gameTie';

export interface TableView {
  phase: Phase;
  round: number;
  stake: number;
  maxHp: number;
  status: Status;
  /** HP the loser of the settled round lost (round and over). */
  loss: number;
  /** 抽牌 or the key in its place. */
  main: KeyView | null;
  stand: KeyView | null;
  /** 离场 is offered. */
  leave: boolean;
  sides: { [K in keyof WireGame['sides']]: SideView } | null;
  /** The user's open choice. */
  pending: WirePending | null;
}

const PHASE = { game_over: 'over', round_over: 'round', shop: 'shop' } as const;
/** The key in 抽牌's place, by phase. */
const MAIN: Partial<Record<Phase, Key>> = { none: 'start', turn: 'hit', over: 'again' };

function side(game: WireGame, who: Who, phase: Phase, before: WireGame | null): SideView {
  const s = game.sides[who]!, shop = phase === 'shop';
  const drew = game.events.some((e) => e.type === 'draw' && !e.forced && e.side === who);
  const view: SideView = {
    ...s,
    who,
    drew,
    gain: drew && before?.round === game.round ? Math.max(0, s.points - before.sides[who]!.points) : 0,
    fresh: Math.min(s.hand.length, game.events.filter((e) => e.type === 'draw' && e.side === who).length),
    cap: shop ? s.base_cap : s.score_cap,
    extra: shop ? s.base_extra : s.extra_points,
    atStake: phase === 'turn' || phase === 'wait' ? Math.min(game.hp_at_stake, s.hp) : 0,
    lost: phase === 'round' || phase === 'over' ? s.hp_lost : 0,
    mark: shop ? null : s.busted ? 'bust' : s.points === s.score_cap ? 'twentyOne' : s.stood ? 'stood' : null,
    goldDelta: game.events.reduce((sum, e) => (e.type === 'gold' && e.side === who && e.reason !== 'buy' && e.reason !== 'refresh' ? sum + (e.delta ?? 0) : sum), 0),
  };
  // The opening comes before the first card: every deck is whole, no points yet.
  return game.reveal_left_s == null ? view : { ...view, hand: [], remaining: s.deck, fresh: 0, points: 0, mark: null };
}

function statusOf({ sides: { user }, winner, round_winner }: WireGame, phase: Phase): Status {
  // A bust or the cap ended the user's turn, not a stand.
  if (phase === 'wait') return user.busted || user.points === user.score_cap ? 'waitDone' : 'wait';
  if (phase === 'shop') return user.ready ? 'shopWait' : 'shop';
  if (phase === 'over') return winner === 'user' ? 'gameWon' : winner ? 'gameLost' : 'gameTie';
  if (phase !== 'round') return phase;
  if (round_winner) return round_winner === 'user' ? 'roundWon' : 'roundLost';
  return user.hp_lost > 0 ? 'roundBothLost' : 'roundTie';
}

/** `before`: the snapshot the table showed until this one. */
export function tableView(game: WireGame | null, before: WireGame | null = null): TableView {
  const legal = game?.legal_actions ?? [];
  const revealing = game?.reveal_left_s != null;
  const phase: Phase = !game ? 'none' : game.phase !== 'play' ? PHASE[game.phase] : revealing || game.pending != null || legal.includes('stand') ? 'turn' : 'wait';
  const key = (k: Key | undefined): KeyView | null => (k ? { key: k, enabled: k === 'start' || k === 'again' || legal.includes(k) } : null);
  return {
    phase,
    round: game?.round ?? 0,
    stake: game?.hp_at_stake ?? 0,
    maxHp: game?.max_hp ?? 0,
    status: game ? statusOf(game, phase) : 'none',
    loss: game ? Math.max(game.sides.user.hp_lost, game.sides.character.hp_lost) : 0,
    main: revealing ? null : key(MAIN[phase]),
    stand: phase === 'turn' && !revealing ? key('stand') : null,
    leave: phase !== 'none' && phase !== 'over',
    sides: game && {
      user: side(game, 'user', phase, before), character: side(game, 'character', phase, before),
      ...(game.sides.guest1 && { guest1: side(game, 'guest1', phase, before) }),
      ...(game.sides.guest2 && { guest2: side(game, 'guest2', phase, before) }),
    },
    pending: game?.pending ?? null,
  };
}
