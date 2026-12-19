// A card's rank in words and a suit's figure, for the places that name a card or a suit without the card art.
import type { Suit } from './api';

const RANK = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

/** Suit figures in a 20 × 20 box. */
const SUIT_PATH: Readonly<Record<Suit, string>> = {
  spades: 'M10 1C7 6 2 8.5 2 12.5a4 4 0 0 0 7 2.6L8 19h4l-1-3.9a4 4 0 0 0 7-2.6C18 8.5 13 6 10 1z',
  hearts: 'M10 18C4 13 1.5 10 1.5 6.5A4.3 4.3 0 0 1 10 4.6a4.3 4.3 0 0 1 8.5 1.9C18.5 10 16 13 10 18z',
  diamonds: 'M10 1l7 9-7 9-7-9z',
  clubs: 'M10 1.5a3.8 3.8 0 0 0-3.4 5.5A3.8 3.8 0 1 0 8.8 13.6L8 19h4l-.8-5.4A3.8 3.8 0 1 0 13.4 7 3.8 3.8 0 0 0 10 1.5z',
};

export const rankText = (rank: number) => RANK[rank] ?? String(rank);

/** A suit's figure alone, in the current text colour. */
export function SuitMark({ suit, className }: { suit: Suit; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 20 20" aria-hidden="true" data-suit={suit}>
      <path d={SUIT_PATH[suit]} fill="currentColor" />
    </svg>
  );
}
