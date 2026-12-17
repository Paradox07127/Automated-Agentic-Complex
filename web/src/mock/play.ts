// GET /play/blackjack and POST /play/blackjack/start|act|leave as agentd answers them (play/blackjack.py, play/table.py).
// `demo=none|turn|wait|round|over|fan` (fan: six cards in the user's hand) in the page address answers GET with that state; any step then plays on from it.
import type { Action, WireCard, WireEvent, WireGame, Who } from '../pages/play/api';
import { hashParam } from './fixtures/pick';
import type { MockRoute } from './types';

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'] as const;
const CAP = 21;
const MAX_HP = 10;

interface Side {
  hp: number;
  deck: WireCard[];
  hand: WireCard[];
  stood: boolean;
}

const card = (rank: number, suit: WireCard['suit']): WireCard => ({ rank, suit, face_up: true });
const pointsOf = (hand: WireCard[]) => hand.reduce((n, c) => n + Math.min(c.rank, 10), 0);
const active = (s: Side) => !s.stood && pointsOf(s.hand) < CAP;

/** A fixed-seed shuffle, so a demo plays the same cards every time. */
function shuffled(seed: number): WireCard[] {
  const deck = SUITS.flatMap((suit) => Array.from({ length: 13 }, (_, i) => card(i + 1, suit)));
  let x = seed;
  for (let i = deck.length - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const j = x % (i + 1);
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return deck;
}

class Game {
  sides: Record<Who, Side> = { user: { hp: MAX_HP, deck: [], hand: [], stood: false }, character: { hp: MAX_HP, deck: [], hand: [], stood: false } };
  dealer: Who = 'character';
  round = 0;
  turn = 0;
  phase: WireGame['phase'] = 'play';
  roundWinner: Who | null = null;
  winner: Who | null = null;
  events: WireEvent[] = [{ type: 'game_start' }];
  seed = 7;

  constructor() {
    this.startRound();
  }

  toMove(): Who | null {
    if (this.phase !== 'play') return null;
    if (active(this.sides.user)) return 'user';
    return active(this.sides.character) ? 'character' : null;
  }

  startRound() {
    this.round += 1;
    this.turn = 1;
    this.phase = 'play';
    this.roundWinner = null;
    for (const who of ['user', 'character'] as const) {
      this.seed += 13;
      Object.assign(this.sides[who], { deck: shuffled(this.seed), hand: [], stood: false });
    }
    this.events.push({ type: 'round_start' });
  }

  step(action: Action): boolean {
    const to = this.toMove();
    if (action === 'advance') {
      if (to === 'character') this.play({ character: this.herChoice() });
      else if (this.phase === 'round_over') {
        this.events = [];
        this.startRound();
      } else return false;
      return true;
    }
    if (to !== 'user') return false;
    this.play(active(this.sides.character) ? { user: action, character: this.herChoice() } : { user: action });
    return true;
  }

  herChoice(): Action {
    return pointsOf(this.sides.character.hand) < 17 ? 'hit' : 'stand';
  }

  play(choices: Partial<Record<Who, Action>>) {
    this.events = [];
    for (const who of [this.dealer, this.dealer === 'user' ? 'character' : 'user'] as const) {
      const choice = choices[who];
      if (!choice) continue;
      const side = this.sides[who];
      if (choice === 'stand') {
        side.stood = true;
        this.events.push({ type: 'stand', side: who });
        continue;
      }
      const c = side.deck.shift()!;
      side.hand.push(c);
      this.events.push({ type: 'hit', side: who }, { type: 'deal', side: who, card: c });
      const p = pointsOf(side.hand);
      if (p > CAP) this.events.push({ type: 'bust', side: who });
      else if (p === CAP) this.events.push({ type: 'twenty_one', side: who });
    }
    this.turn += 1;
    if (!active(this.sides.user) && !active(this.sides.character)) this.settle();
  }

  settle() {
    const [u, c] = [pointsOf(this.sides.user.hand), pointsOf(this.sides.character.hand)];
    const [ub, cb] = [u > CAP, c > CAP];
    const winner: Who | null = ub !== cb ? (ub ? 'character' : 'user') : ub || u === c ? null : u > c ? 'user' : 'character';
    let loss = 0;
    if (winner) {
      const loser = this.sides[winner === 'user' ? 'character' : 'user'];
      loss = Math.min(this.round, loser.hp);
      loser.hp -= loss;
    }
    this.roundWinner = winner;
    this.phase = 'round_over';
    this.events.push({ type: 'round_end', winner, hp_loss: loss });
    if (winner && this.sides[winner === 'user' ? 'character' : 'user'].hp === 0) {
      this.phase = 'game_over';
      this.winner = winner;
      this.events.push({ type: 'game_end', winner });
    }
  }

  snapshot(): WireGame {
    const to = this.toMove();
    const legal: Action[] = to === 'user' ? ['hit', 'stand'] : to || this.phase === 'round_over' ? ['advance'] : [];
    const side = (s: Side) => {
      const points = pointsOf(s.hand);
      return { hand: s.hand.map((c) => ({ ...c })), points, busted: points > CAP, stood: s.stood, hp: s.hp, deck_count: s.deck.length };
    };
    return {
      round: this.round, turn: this.turn, phase: this.phase, dealer: this.dealer, to_move: to, legal_actions: legal, score_cap: CAP, max_hp: MAX_HP,
      hp_at_stake: this.round, sides: { user: side(this.sides.user), character: side(this.sides.character) }, round_winner: this.roundWinner, winner: this.winner,
      events: this.events.map((e) => ({ ...e })),
    };
  }
}

/** A game set to a demo state: hands, hp and phase as given, settled when the phase says so. */
function staged(o: { round: number; user: WireCard[]; character: WireCard[]; hp: [number, number]; stood?: Who[]; settle?: boolean; dealt?: Who[] }): Game {
  const g = new Game();
  g.round = o.round;
  g.turn = o.user.length + 1;
  g.sides.user = { ...g.sides.user, hand: o.user, hp: o.hp[0], stood: o.stood?.includes('user') ?? false };
  g.sides.character = { ...g.sides.character, hand: o.character, hp: o.hp[1], stood: o.stood?.includes('character') ?? false };
  g.events = (o.dealt ?? []).map((who) => ({ type: 'deal', side: who, card: g.sides[who].hand.at(-1)! }));
  if (o.settle) g.settle();
  return g;
}

const DEMOS: Record<string, () => Game | null> = {
  none: () => null,
  turn: () => staged({ round: 2, user: [card(9, 'hearts'), card(4, 'spades')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], dealt: ['user', 'character'] }),
  wait: () => staged({ round: 3, user: [card(10, 'diamonds'), card(7, 'clubs')], character: [card(5, 'spades'), card(6, 'hearts')], hp: [8, 7], stood: ['user'] }),
  round: () => staged({ round: 2, user: [card(1, 'spades'), card(12, 'hearts'), card(10, 'clubs')], character: [card(8, 'diamonds'), card(6, 'clubs'), card(11, 'spades')], hp: [8, 10], dealt: ['user', 'character'], settle: true }),
  fan: () => staged({ round: 3, user: [card(1, 'clubs'), card(2, 'hearts'), card(3, 'spades'), card(2, 'diamonds'), card(4, 'clubs'), card(5, 'hearts')], character: [card(10, 'spades'), card(7, 'hearts')], hp: [6, 5], dealt: ['user'] }),
  over: () => staged({ round: 4, user: [card(10, 'spades'), card(9, 'diamonds')], character: [card(7, 'hearts'), card(5, 'clubs'), card(13, 'diamonds')], hp: [3, 2], stood: ['user'], dealt: ['character'], settle: true }),
};

let table: Game | null | undefined;
let shown: string | null | undefined;

/** The table of the page address's demo: set afresh when the demo changes. */
function current(): Game | null {
  const demo = hashParam('demo');
  if (table === undefined || demo !== shown) {
    shown = demo;
    table = demo && demo in DEMOS ? DEMOS[demo]!() : new Game();
  }
  return table;
}

const body = () => ({ game: current()?.snapshot() ?? null });

export const routes: MockRoute[] = [
  { method: 'GET', path: '/play/blackjack', handler: () => ({ status: 200, body: body() }) },
  {
    method: 'POST',
    path: '/play/blackjack/start',
    handler: () => {
      current();
      table = new Game();
      return { status: 200, body: body() };
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/leave',
    handler: () => {
      current();
      table = null;
      return { status: 200, body: body() };
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/act',
    handler: (req) => {
      const action = (req.body as { action?: unknown } | null)?.action;
      if (action !== 'hit' && action !== 'stand' && action !== 'advance') return { status: 400, body: { error: 'invalid_payload' } };
      const g = current();
      if (!g) return { status: 409, body: { error: 'no_game' } };
      if (!g.step(action)) return { status: 409, body: { error: 'illegal_action' } };
      return { status: 200, body: body() };
    },
  },
];
