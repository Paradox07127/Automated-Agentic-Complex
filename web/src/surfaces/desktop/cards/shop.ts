// The shop between rounds as the user sees it: what each shelf slot can do now, the relic bar and a deck by suit.
import type { ChangeOption, Suit, WireCard, WireGame, WireSlot } from './api';
import { SUITS } from './model';

/** open: can be bought; sold: bought this visit; poor: costs more gold than the user has; full: a relic with every slot taken. */
export type SlotState = 'open' | 'sold' | 'poor' | 'full';

export interface SlotView {
  index: number;
  slot: WireSlot;
  state: SlotState;
  /** Percent off the full price; 0 without a discount. */
  off: number;
}

export interface ShelfView {
  slots: SlotView[];
  gold: number;
  refreshCost: number;
  /** Relics that take a slot. */
  used: number;
  relicSlots: number;
}

/** The user's shelf in `game`; `extra(id)` tells a relic that takes no slot. Null outside the shop. */
export function shelfView(game: WireGame, extra: (id: string) => boolean): ShelfView | null {
  if (game.phase !== 'shop' || !game.shop) return null;
  const me = game.sides.user;
  const gold = me.gold ?? 0;
  const used = (me.relics ?? []).filter((id) => !extra(id)).length;
  const relicSlots = me.relic_slots ?? 4;
  const slots = game.shop.slots.map((slot, index): SlotView => {
    const state: SlotState = slot.sold ? 'sold'
      : slot.kind === 'relic' && !extra(slot.id) && used >= relicSlots ? 'full'
      : slot.price > gold ? 'poor'
      : 'open';
    const off = slot.full_price > slot.price ? Math.round((1 - slot.price / slot.full_price) * 100) : 0;
    return { index, slot, state, off };
  });
  return { slots, gold, refreshCost: game.shop.refresh_cost, used, relicSlots };
}

/** A deck's cards by suit, in suit order, with how many of each are temporary. */
export function bySuit(deck: readonly WireCard[]): { suit: Suit; cards: WireCard[]; temp: number }[] {
  return SUITS.map((suit) => {
    const cards = deck.filter((c) => c.suit === suit).sort((a, b) => a.rank - b.rank);
    return { suit, cards, temp: cards.filter((c) => c.temp).length };
  });
}

/** What this round did to each of `cards` (deck cards): drawn when it is in the hand, thrown when it is neither in the hand nor
 *  in `pile` (the cards left), null otherwise; without a pile no card counts as thrown. */
export function roundMarks(cards: readonly WireCard[], hand: readonly WireCard[], pile: readonly WireCard[] | null): ('drawn' | 'thrown' | null)[] {
  const key = (c: WireCard) => `${c.rank}/${c.suit}/${c.enh ?? ''}/${c.temp ? 1 : 0}`;
  const count = (list: readonly WireCard[]) => list.reduce((m, c) => m.set(key(c), (m.get(key(c)) ?? 0) + 1), new Map<string, number>());
  const held = count(hand);
  const left = pile ? count(pile) : null;
  const take = (m: Map<string, number>, k: string) => {
    const n = m.get(k) ?? 0;
    if (n > 0) m.set(k, n - 1);
    return n > 0;
  };
  return cards.map((c) => (take(held, key(c)) ? 'drawn' : left && !take(left, key(c)) ? 'thrown' : null));
}

/** Whether a card change's option would change `card`: a suit or enhance it already has, or the rank it already is, would not. */
export function changes(option: ChangeOption, card: WireCard): boolean {
  if (option.type === 'suit') return card.suit !== option.value;
  if (option.type === 'enh') return (card.enh ?? null) !== option.value;
  if (option.type === 'rank') return card.rank !== option.value;
  return true;
}
