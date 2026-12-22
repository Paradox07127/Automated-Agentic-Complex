// GET /play/blackjack and POST /play/blackjack/start|act|leave as agentd answers them (play/blackjack.py, play/table.py),
// without the table's clock: a choice here never times out. A settled round's summary counts down, then opens the next round
// (the shop is a demo's) or, after the last round, ends the summary, and tells onTableChange.
// `demo=none|turn|wait|bust|full|round|over|fan` (bust / full: the user over 21 / at 21; fan: six cards in the user's hand) in
// the page address answers GET with that state; any step then plays on from it.
// `demo=settle|settlebust|shop|shopfull|shopwait|pack|change|suit|peek|rewind|relic` adds the shop layer as the contract shapes it
// (notes/plans/2026-12-17-cardgame-shop-contract.md): gold, relics, decks, the shelf, a pending choice, relic events. Ids are the
// game's; their words come from the room package. POST /play/blackjack/shop answers a pick, buy, lock, refresh or finish on it.
import type { Action, WireCard, WireEvent, WireGame, WireSide, WireSlot, Who } from '../surfaces/desktop/cards/api';
import type { MockRoute } from './types';
import { hashQuery } from '../ui/pageQuery';

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'] as const;
const SEATS = ['user', 'character'] as const;
const CAP = 21;
const MAX_HP = 10;
const CHOICE_S = 15;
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
  events: WireEvent[] = [{ type: 'game_start', dealer: 'character' }];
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
    this.events.push({ type: 'round_start', dealer: this.dealer });
    for (const who of this.order()) this.draw(who, true);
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

  draw(who: Who, forced: boolean) {
    const s = this.sides[who];
    const c = s.deck.shift()!;
    s.hand.push(c);
    this.events.push({ type: 'draw', side: who, card: c, forced });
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
        this.events.push({ type: 'stand', side: who, timeout: false });
      } else this.draw(who, false);
    }
    this.turn += 1;
    if (!this.choosing().length) this.settle();
  }

  settle() {
    const scores = SEATS.filter((w) => pointsOf(this.sides[w].hand) <= CAP).map((w) => [w, pointsOf(this.sides[w].hand)] as const);
    const top = Math.max(...scores.map(([, p]) => p));
    const first = scores.filter(([, p]) => p === top).map(([w]) => w);
    const lost: Partial<Record<Who, number>> = {};
    for (const who of SEATS) {
      if (first.includes(who)) continue;
      const s = this.sides[who];
      s.lost = lost[who] = Math.min(hpLoss(this.round), s.hp);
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
    this.events.push({ type: 'round_end', winner: this.roundWinner, hp_loss: lost });
    const left = SEATS.filter((w) => this.sides[w].hp > 0);
    if (left.length <= 1) {
      this.phase = 'game_over';
      this.winner = left[0] ?? null;
      this.events.push({ type: 'game_end', winner: this.winner });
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
      return {
        hand: s.hand.map((c) => ({ ...c })), points, score_cap: CAP, base_cap: CAP, extra_points: 0, base_extra: 0, busted: points > CAP, stood: s.stood,
        timed_out: false, hp: s.hp, hp_lost: s.lost, deck_count: s.deck.length, deck: [...s.hand, ...s.deck], gold: 0, relics: [], relics_used: 0, relic_slots: 4, slotless_relics: ['R95', 'R96', 'R98', 'R99'], ready: false,
        // blackjack.py `bust_pct`: the share of the cards left that would take the points over the cap, an ace as 1.
        bust_pct: s.deck.length ? Math.floor((s.deck.filter((c) => points + Math.min(c.rank, 10) > CAP).length * 100) / s.deck.length + 0.5) : 0,
        pick_tip: !s.deck.length ? 'no_cards' : s.hand.length >= HAND_CAP ? 'full' : 'bust',
        remaining: [...s.deck].sort((a, b) => a.rank - b.rank || SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit)),
      };
    };
    return {
      round: this.round, turn: this.turn, phase: this.phase, dealer: this.dealer, to_move: choosing.includes('user') ? 'user' : choosing.length ? 'character' : null,
      legal_actions: legal, choice_s: CHOICE_S, choice_left_s: choosing.includes('user') ? CHOICE_S : null, max_hp: MAX_HP, hp_at_stake: hpLoss(this.round),
      settle_left_s: this.settleLeft(), settle_count_s: SETTLE_COUNT_S,
      round_winner: this.roundWinner, winner: this.winner,
      events: this.events.map((e) => ({ ...e })),
      ...this.patch,
      sides: { user: { ...side(this.sides.user), ...this.sidePatch.user }, character: { ...side(this.sides.character), ...this.sidePatch.character } },
    };
  }
}

/** A game set to a demo state: hands, hp and phase as given, settled when the phase says so. */
function staged(o: { round: number; user: WireCard[]; character: WireCard[]; hp: [number, number]; stood?: Who[]; settle?: boolean; drawn?: Who[] }): Game {
  const g = new Game();
  const held = [...o.user, ...o.character];
  for (const who of SEATS) g.sides[who].deck = g.sides[who].deck.filter((c) => !held.some((h) => h.rank === c.rank && h.suit === c.suit));
  g.round = o.round;
  g.turn = o.user.length;
  g.sides.user = { ...g.sides.user, hand: o.user, hp: o.hp[0], stood: o.stood?.includes('user') ?? false };
  g.sides.character = { ...g.sides.character, hand: o.character, hp: o.hp[1], stood: o.stood?.includes('character') ?? false };
  g.events = (o.drawn ?? []).map((who) => ({ type: 'draw', side: who, card: g.sides[who].hand.at(-1)!, forced: false }));
  if (o.settle) g.settle();
  return g;
}

const slot = (kind: WireSlot['kind'], id: string, price: number, full = price, o: Partial<WireSlot> = {}): WireSlot => ({ kind, id, price, full_price: full, locked: false, sold: false, full: false, ...o });
const DECK = [card(1, 'spades'), card(3, 'hearts'), { ...card(5, 'hearts'), enh: 'gold' as const }, card(7, 'clubs'), card(9, 'diamonds'), card(10, 'diamonds'),
  card(12, 'hearts'), card(13, 'clubs'), { ...card(4, 'diamonds'), temp: true }, card(8, 'spades'), card(6, 'diamonds')];
/** Both seats' shop-layer fields: the user with two relics, her with one. */
function layer(g: Game, user: Partial<WireSide> = {}, character: Partial<WireSide> = {}): Game {
  g.sidePatch = {
    user: { gold: 5, extra_points: 3, base_extra: 3, base_cap: 21, relics: ['R22', 'R84'], relics_used: 2, relic_slots: 4, deck: DECK, ready: false, ...user },
    character: { gold: 8, extra_points: 0, base_cap: 21, relics: ['R61'], relics_used: 1, relic_slots: 4, deck: DECK.slice(0, 9), ready: true, ...character },
  };
  return g;
}
/** The shop of round `round` with `slots` and maybe a pending choice. */
function shop(round: number, slots: WireSlot[], o: Partial<WireGame> = {}, user: Partial<WireSide> = {}, character: Partial<WireSide> = {}): Game {
  const g = layer(staged({ round, user: [], character: [], hp: [7, 9] }), user, character);
  g.patch = { phase: 'shop', legal_actions: [], to_move: null, choice_left_s: null, shop_s: 90, shop_left_s: 59, turn_limit: 15, shop: { slots: slots.map((s) => ({ ...s })), refresh_cost: 1, pending: null }, pending: null, ...o };
  return g;
}
const SHELF = [slot('relic', 'R85', 3, 6), slot('relic', 'R41', 3, 6), slot('relic', 'R96', 3, 6, { locked: true }), slot('pack', 'FaceCardPack', 1), slot('change', 'FreeCardChange', 2)];

const DEMOS: Record<string, () => Game | null> = {
  none: () => null,
  turn: () => staged({ round: 2, user: [card(9, 'hearts'), card(4, 'spades')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], drawn: ['user', 'character'] }),
  wait: () => staged({ round: 3, user: [card(10, 'diamonds'), card(7, 'clubs')], character: [card(5, 'spades'), card(6, 'hearts')], hp: [8, 7], stood: ['user'] }),
  round: () => staged({ round: 2, user: [card(1, 'spades'), card(12, 'hearts'), card(10, 'clubs')], character: [card(8, 'diamonds'), card(6, 'clubs'), card(11, 'spades')], hp: [8, 10], drawn: ['user', 'character'], settle: true }),
  bust: () => staged({ round: 2, user: [card(9, 'hearts'), card(4, 'spades'), card(12, 'clubs')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], stood: ['user'], drawn: ['user'] }),
  full: () => staged({ round: 2, user: [card(10, 'hearts'), card(5, 'spades'), card(6, 'diamonds')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], stood: ['user'], drawn: ['user'] }),
  fan: () => staged({ round: 3, user: [card(1, 'clubs'), card(2, 'hearts'), card(3, 'spades'), card(2, 'diamonds'), card(4, 'clubs'), card(5, 'hearts')], character: [card(10, 'spades'), card(7, 'hearts')], hp: [6, 5], drawn: ['user'] }),
  settle: () => {
    const g = layer(staged({ round: 2, user: [card(1, 'spades'), card(12, 'hearts'), card(10, 'clubs')], character: [card(8, 'diamonds'), card(6, 'clubs'), card(11, 'spades')], hp: [8, 10], drawn: ['user', 'character'], settle: true }), { gold: 6 }, { gold: 3 });
    g.events.push({ type: 'gold', side: 'user', delta: 6, reason: 'settle' }, { type: 'gold', side: 'character', delta: 3, reason: 'settle' });
    g.patch = { shop_s: 90 };
    return g;
  },
  settlebust: () => {
    const g = layer(staged({ round: 3, user: [card(9, 'spades'), card(8, 'hearts'), card(7, 'clubs')], character: [card(10, 'diamonds'), card(6, 'clubs'), card(1, 'spades')], hp: [7, 9], drawn: ['user'], settle: true }), { gold: 6, extra_points: 0 }, { gold: 10, extra_points: 2 });
    g.events.push({ type: 'gold', side: 'user', delta: 3, reason: 'settle' }, { type: 'gold', side: 'character', delta: 6, reason: 'settle' });
    g.patch = { shop_s: 90 };
    return g;
  },
  shop: () => shop(3, SHELF),
  shopfull: () => shop(5, [slot('relic', 'R71', 6, 6, { full: true }), slot('pack', 'LargeCardPack', 1, 1, { sold: true }), slot('change', 'EnhanceCardChange', 2), slot('pack', 'FaceCardPack', 1), slot('change', 'SuitCardChange', 2)], {},
    { gold: 1, relics: ['R22', 'R84', 'R41', 'R85', 'R98'], relics_used: 4 }),
  shopwait: () => shop(3, SHELF, {}, { ready: true }, { ready: false }),
  pack: () => shop(3, SHELF.map((s, i) => (i === 3 ? { ...s, sold: true } : s)), { pending: { kind: 'pack', offer: [card(11, 'spades'), { ...card(12, 'hearts'), enh: 'kingdom' }, card(13, 'diamonds')] } }),
  change: () => shop(3, SHELF.map((s, i) => (i === 4 ? { ...s, sold: true } : s)), { pending: { kind: 'change', change: 'FreeCardChange', cards: [0, 1, 2, 3, 4, 6, 7], options: [{ type: 'rank', value: 7 }, { type: 'suit', value: 'hearts' }, { type: 'enh', value: 'rewind' }, { type: 'delete' }] } }),
  suit: () => shop(3, SHELF.map((s, i) => (i === 0 ? { ...s, sold: true } : s)), { pending: { kind: 'suit', relic: 'R74', counts: { spades: 2, hearts: 3, diamonds: 4, clubs: 2 }, last: 'diamonds' } }),
  peek: () => {
    const g = layer(staged({ round: 3, user: [card(9, 'hearts'), card(4, 'spades')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10] }));
    g.patch = { pending: { kind: 'peek', offer: [card(2, 'clubs'), { ...card(7, 'hearts'), enh: 'colorful' }, { ...card(10, 'spades'), enh: 'gold' }] } };
    return g;
  },
  rewind: () => {
    const g = layer(staged({ round: 3, user: [card(9, 'hearts'), { ...card(6, 'spades'), enh: 'rewind' }], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], drawn: ['user'] }));
    g.patch = { pending: { kind: 'rewind', card: { ...card(6, 'spades'), enh: 'rewind' } } };
    return g;
  },
  relic: () => {
    const g = layer(staged({ round: 3, user: [card(9, 'hearts'), card(4, 'spades')], character: [card(13, 'clubs'), card(3, 'diamonds')], hp: [8, 10], drawn: ['user', 'character'] }));
    g.events.push({ type: 'relic', side: 'user', relic: 'R85', effects: [{ type: 'extra', value: 1 }, { type: 'rank', value: 2 }] }, { type: 'relic', side: 'character', relic: 'R61', effects: [{ type: 'cap', value: 3 }] });
    return g;
  },
  over: () => layer(staged({ round: 4, user: [card(10, 'spades'), card(9, 'diamonds')], character: [card(7, 'hearts'), card(5, 'clubs'), card(13, 'diamonds')], hp: [3, 2], stood: ['user'], drawn: ['character'], settle: true }), { extra_points: 0 }),
};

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
    seat(demo && demo in DEMOS ? DEMOS[demo]!() : new Game());
  }
  if (table?.settleLeft() === 0) table.endSummary();
  return table ?? null;
}

const body = () => ({ game: structuredClone(current()?.snapshot() ?? null) });

export const routes: MockRoute[] = [
  { method: 'GET', path: '/play/blackjack', handler: () => ({ status: 200, body: body() }) },
  {
    method: 'POST',
    path: '/play/blackjack/start',
    handler: () => {
      current();
      seat(new Game());
      return { status: 200, body: body() };
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/leave',
    handler: () => {
      current();
      seat(null);
      return { status: 200, body: body() };
    },
  },
  {
    method: 'POST',
    path: '/play/blackjack/shop',
    handler: (req) => {
      const b = (req.body ?? {}) as { action?: string; slot?: number };
      const g = current();
      if (!g) return { status: 409, body: { error: 'no_game' } };
      const p = g.patch;
      const slots = p.shop?.slots ?? [];
      if (b.action === 'pick' && p.pending) p.pending = null;
      else if (b.action === 'buy' && slots[b.slot ?? -1]) slots[b.slot!] = { ...slots[b.slot!]!, sold: true };
      else if (b.action === 'lock' && slots[b.slot ?? -1]) slots[b.slot!] = { ...slots[b.slot!]!, locked: !slots[b.slot!]!.locked };
      else if (b.action === 'refresh' && p.shop) p.shop = { ...p.shop, refresh_cost: p.shop.refresh_cost + 1 };
      else if (b.action === 'finish' && g.sidePatch.user) g.sidePatch.user.ready = true;
      else return { status: 409, body: { error: 'illegal_action' } };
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
