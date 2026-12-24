// GET /play/blackjack and POST /play/blackjack/start|act|leave as agentd answers them (play/blackjack.py, play/table.py),
// without the leave after ten minutes. A settled round's summary counts down, then opens the next round
// or, after the last round, ends the summary, and tells onTableChange. `demo=peek` lays a pending relic choice over the table;
// POST /play/blackjack/shop picks from it.
import type { Action, WireCard, WireEvent, WireGame, WireSide, Who } from '../surfaces/desktop/cards/api';
import type { MockRoute } from './types';
import { bad, ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'] as const;
const SEATS = ['user', 'character'] as const;
const CAP = 21;
const MAX_HP = 10;
const HAND_CAP = 15;
/** blackjack.py SETTLE_IN_S + SETTLE_COUNT_S. */
const SETTLE_IN_S = 3;
const SETTLE_COUNT_S = 3.9;

interface Side {
  hp: number;
  deck: WireCard[];
  hand: WireCard[];
  stood: boolean;
  lost: number;
}

const card = (rank: number, suit: WireCard['suit']): WireCard => ({ rank, suit, face_up: true });
/** blackjack.py `hand_points`: an ace counts 11 while that keeps the hand at or under the cap. */
function pointsOf(hand: WireCard[]): number {
  let n = hand.reduce((sum, c) => sum + Math.min(c.rank, 10), 0);
  for (const c of hand) if (c.rank === 1 && n + 10 <= CAP) n += 10;
  return n;
}
const hpLoss = (round: number) => (round >= 4 ? 3 : round >= 2 ? 2 : 1);
const other = (who: Who): Who => (who === 'user' ? 'character' : 'user');

/** A fixed-seed shuffle, so a demo plays the same cards every time. */
function shuffle(deck: WireCard[], seed: number): WireCard[] {
  const out = [...deck];
  let x = seed;
  for (let i = out.length - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const j = x % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Which card of the two decks it is. */
const uidOf = (c: WireCard) => SUITS.indexOf(c.suit) * 13 + c.rank;
/** A side with its cards as agentd sends them: every field there. */
const dealt = (side: WireSide): WireSide => {
  const shown = (c: WireCard) => ({ enh: null, temp: false, ...c, uid: uidOf(c) });
  return { ...side, hand: side.hand.map(shown), deck: side.deck.map(shown), remaining: side.remaining.map(shown) };
};

class Game {
  sides: Record<Who, Side> = { user: { hp: MAX_HP, deck: [], hand: [], stood: false, lost: 0 }, character: { hp: MAX_HP, deck: [], hand: [], stood: false, lost: 0 } };
  dealer: Who = 'character';
  round = 0;
  turn = 0;
  phase: WireGame['phase'] = 'play';
  /** When the settled round's summary went up; null while none is. */
  settledAt: number | null = null;
  /** Ends the summary when its time is up, as the table's clock does. */
  summary: ReturnType<typeof setTimeout> | undefined;
  roundWinner: Who | null = null;
  winner: Who | null = null;
  events: WireEvent[] = [{ type: 'game_start' }];
  seed = 7;
  /** The shop layer a demo lays over the snapshot. */
  patch: Partial<WireGame> = {};
  sidePatch: Partial<Record<Who, Partial<WireSide>>> = {};

  constructor() {
    const shared = shuffle(SUITS.flatMap((suit) => Array.from({ length: 13 }, (_, i) => card(i + 1, suit))), this.seed);
    shared.slice(0, 20).forEach((c, k) => this.sides[SEATS[k % 2]!].deck.push(c));
    this.startRound();
  }

  choosing(): Who[] {
    return this.phase === 'play' ? SEATS.filter((w) => this.sides[w].hp > 0 && !this.sides[w].stood) : [];
  }

  order(): Who[] {
    return [this.dealer, other(this.dealer)];
  }

  startRound() {
    if (this.round) this.dealer = other(this.dealer);
    this.round += 1;
    this.turn = 1;
    this.phase = 'play';
    this.roundWinner = null;
    for (const who of SEATS) {
      const s = this.sides[who];
      this.seed += 13;
      Object.assign(s, { deck: shuffle([...s.deck, ...s.hand], this.seed), hand: [], stood: false, lost: 0 });
    }
    this.events.push({ type: 'round_start' });
    for (const who of this.order()) this.draw(who);
  }

  step(action: Action): boolean {
    const choosing = this.choosing();
    if (action === 'advance') {
      if (!choosing.length || choosing.includes('user')) return false;
      this.play({});
      return true;
    }
    if (!choosing.includes('user') || (action === 'hit' && !this.sides.user.deck.length)) return false;
    this.play({ user: action });
    return true;
  }

  draw(who: Who) {
    const s = this.sides[who];
    const c = s.deck.shift()!;
    s.hand.push(c);
    this.events.push({ type: 'draw', side: who });
    const p = pointsOf(s.hand);
    if (p > CAP) {
      s.stood = true;
      this.events.push({ type: 'bust', side: who });
    } else if (p === CAP) {
      s.stood = true;
      this.events.push({ type: 'twenty_one', side: who });
    }
  }

  play(choices: Partial<Record<Who, Action>>) {
    this.events = [];
    for (const who of this.choosing()) {
      const s = this.sides[who];
      choices[who] ??= s.deck.length && pointsOf(s.hand) < 17 ? 'hit' : 'stand';
    }
    for (const who of this.order()) {
      const choice = choices[who];
      if (!choice) continue;
      if (choice === 'stand') {
        this.sides[who].stood = true;
        this.events.push({ type: 'stand', side: who });
      } else this.draw(who);
    }
    this.turn += 1;
    if (!this.choosing().length) this.settle();
  }

  settle() {
    const scores = SEATS.filter((w) => pointsOf(this.sides[w].hand) <= CAP).map((w) => [w, pointsOf(this.sides[w].hand)] as const);
    const top = Math.max(...scores.map(([, p]) => p));
    const first = scores.filter(([, p]) => p === top).map(([w]) => w);
    for (const who of SEATS) {
      if (first.includes(who)) continue;
      const s = this.sides[who];
      s.lost = Math.min(hpLoss(this.round), s.hp);
      s.hp -= s.lost;
    }
    this.roundWinner = first.length === 1 ? first[0]! : null;
    this.phase = 'round_over';
    this.settledAt = performance.now();
    this.summary = setTimeout(() => {
      this.endSummary();
      const game = this.snapshot();
      changed.forEach((cb) => cb(game));
    }, (SETTLE_IN_S + SETTLE_COUNT_S) * 1000);
    this.events.push({ type: 'round_end' });
    const left = SEATS.filter((w) => this.sides[w].hp > 0);
    if (left.length <= 1) {
      this.phase = 'game_over';
      this.winner = left[0] ?? null;
      this.events.push({ type: 'game_end' });
    }
  }

  /** Seconds left of the summary; null while none is up. */
  settleLeft(): number | null {
    return this.settledAt == null ? null : Math.max(0, SETTLE_IN_S + SETTLE_COUNT_S - (performance.now() - this.settledAt) / 1000);
  }

  /** The summary has had its time: the next round, or the game's result. */
  endSummary() {
    clearTimeout(this.summary);
    this.settledAt = null;
    this.events = [];
    if (this.phase === 'round_over') this.startRound();
  }

  snapshot(): WireGame {
    const choosing = this.choosing();
    const legal: Action[] = choosing.includes('user') ? (this.sides.user.deck.length ? ['hit', 'stand'] : ['stand'])
      : choosing.length ? ['advance'] : [];
    const side = (s: Side): WireSide => {
      const points = pointsOf(s.hand);
      const own: WireSide & Record<'deck_backs' | 'deck_uids' | 'discards', unknown[]> = {
        hand: s.hand, points, score_cap: CAP, base_cap: CAP, extra_points: 0, base_extra: 0, busted: points > CAP, stood: s.stood,
        hp: s.hp, hp_lost: s.lost, deck: [...s.hand, ...s.deck], gold: 0, relics: [], relics_used: 0, relic_slots: 4, slotless_relics: ['R95', 'R96', 'R98', 'R99'], ready: false,
        // blackjack.py `bust_pct`: the share of the cards left that would take the points over the cap, an ace as 1.
        bust_pct: s.deck.length ? Math.floor((s.deck.filter((c) => points + Math.min(c.rank, 10) > CAP).length * 100) / s.deck.length + 0.5) : 0,
        pick_tip: !s.deck.length ? 'no_cards' : s.hand.length >= HAND_CAP ? 'full' : 'bust',
        remaining: [...s.deck].sort((a, b) => a.rank - b.rank || SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)),
        deck_backs: s.deck.map((c) => c.enh ?? null), deck_uids: s.deck.map(uidOf), discards: [],
      };
      return own;
    };
    return {
      round: this.round, turn: this.turn, phase: this.phase, dealer: this.dealer,
      legal_actions: legal, max_hp: MAX_HP, hp_at_stake: hpLoss(this.round),
      shop: null, pending: null, settle_left_s: this.settleLeft(), settle_count_s: SETTLE_COUNT_S,
      round_winner: this.roundWinner, winner: this.winner,
      events: this.events.map((e) => ({ ...e })),
      ...this.patch,
      sides: { user: dealt({ ...side(this.sides.user), ...this.sidePatch.user }), character: dealt({ ...side(this.sides.character), ...this.sidePatch.character }) },
    };
  }
}

/** `demo=peek`: her second draw waits on a relic's look at three cards. */
function peek(): Game {
  const g = new Game();
  const hands: Record<Who, WireCard[]> = { user: [card(9, 'hearts'), card(4, 'spades')], character: [card(13, 'clubs'), card(3, 'diamonds')] };
  const held = [...hands.user, ...hands.character];
  for (const who of SEATS) {
    const s = g.sides[who];
    Object.assign(s, { deck: s.deck.filter((c) => !held.some((h) => h.rank === c.rank && h.suit === c.suit)), hand: hands[who] });
  }
  Object.assign(g, { round: 3, turn: 2, events: [] });
  g.sides.user.hp = 8;
  g.sidePatch = {
    user: { gold: 5, extra_points: 3, base_extra: 3, base_cap: 21, relics: ['R22', 'R84'], relics_used: 2, deck: DECK },
    character: { gold: 8, relics: ['R61'], relics_used: 1, deck: DECK.slice(0, 9), ready: true },
  };
  g.patch = { pending: { kind: 'peek', offer: [card(2, 'clubs'), { ...card(7, 'hearts'), enh: 'colorful' }, { ...card(10, 'spades'), enh: 'gold' }] } };
  return g;
}
const DECK = [card(1, 'spades'), card(3, 'hearts'), { ...card(5, 'hearts'), enh: 'gold' as const }, card(7, 'clubs'), card(9, 'diamonds'), card(10, 'diamonds'),
  card(12, 'hearts'), card(13, 'clubs'), { ...card(4, 'diamonds'), temp: true }, card(8, 'spades'), card(6, 'diamonds')];

let table: Game | null | undefined;
let shown: string | null | undefined;
const changed = new Set<(game: WireGame) => void>();

/** Calls `cb` with the table each time it moves on by itself, as agentd's `blackjack` feed event; returns the unsubscribe. */
export function onTableChange(cb: (game: WireGame) => void): () => void {
  changed.add(cb);
  return () => void changed.delete(cb);
}

/** Puts `g` on the table; the table it replaces stops its clock. */
function seat(g: Game | null) {
  if (table) clearTimeout(table.summary);
  table = g;
}

/** The table of the page address's demo: set afresh when the demo changes. */
function current(): Game | null {
  const demo = hashQuery().get('demo');
  if (table === undefined || demo !== shown) {
    shown = demo;
    seat(demo === 'peek' ? peek() : new Game());
  }
  if (table?.settleLeft() === 0) table.endSummary();
  return table ?? null;
}

const body = () => ({ game: structuredClone(current()?.snapshot() ?? null) });

export const routes: MockRoute[] = [
  { method: 'GET', path: '/play/blackjack', handler: () => ok(body()) },
  {
    method: 'POST',
    path: '/play/blackjack/start',
    handler: () => {
      current();
      seat(new Game());
      return ok(body());
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/leave',
    handler: () => {
      current();
      seat(null);
      return ok(body());
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/shop',
    handler: (req) => {
      const g = current();
      if (!g) return bad('no_game', 409);
      if ((req.body as { action: string }).action !== 'pick' || !g.patch.pending) return bad('illegal_action', 409);
      g.patch.pending = null;
      return ok(body());
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/act',
    handler: (req) => {
      const { action } = req.body as { action: Action };
      const g = current();
      if (!g) return bad('no_game', 409);
      if (!g.step(action)) return bad('illegal_action', 409);
      return ok(body());
    },
  },
];
