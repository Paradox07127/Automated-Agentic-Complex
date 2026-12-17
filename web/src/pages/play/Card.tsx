// Playing cards drawn here: a face with its rank and suit in two corners and a centre figure, and a back with a line pattern.
import { useId } from 'react';
import type { Suit, WireCard } from './api';
import styles from './Card.module.css';

const RANK = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

/** Suit figures in a 20 × 20 box. */
const SUIT_PATH: Readonly<Record<Suit, string>> = {
  spades: 'M10 1C7 6 2 8.5 2 12.5a4 4 0 0 0 7 2.6L8 19h4l-1-3.9a4 4 0 0 0 7-2.6C18 8.5 13 6 10 1z',
  hearts: 'M10 18C4 13 1.5 10 1.5 6.5A4.3 4.3 0 0 1 10 4.6a4.3 4.3 0 0 1 8.5 1.9C18.5 10 16 13 10 18z',
  diamonds: 'M10 1l7 9-7 9-7-9z',
  clubs: 'M10 1.5a3.8 3.8 0 0 0-3.4 5.5A3.8 3.8 0 1 0 8.8 13.6L8 19h4l-.8-5.4A3.8 3.8 0 1 0 13.4 7 3.8 3.8 0 0 0 10 1.5z',
};

export const rankText = (rank: number) => RANK[rank] ?? String(rank);

function Pip({ suit, x, y, size }: { suit: Suit; x: number; y: number; size: number }) {
  return <path d={SUIT_PATH[suit]} transform={`translate(${x} ${y}) scale(${size / 20})`} />;
}

/** A suit's figure alone, in the current text colour. */
export function SuitMark({ suit, className }: { suit: Suit; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 20 20" aria-hidden="true" data-suit={suit}>
      <path d={SUIT_PATH[suit]} fill="currentColor" />
    </svg>
  );
}

/** One corner index: rank over a small suit. */
function Corner({ card }: { card: WireCard }) {
  return (
    <g className={styles.corner}>
      <text x="13" y="24" textAnchor="middle" fontSize="20" className={styles.rank}>
        {rankText(card.rank)}
      </text>
      <Pip suit={card.suit} x={7} y={29} size={12} />
    </g>
  );
}

/** A face-up card, 100 × 140 user units; `label` is its name for screen readers. */
export function CardFace({ card, label }: { card: WireCard; label: string }) {
  const court = card.rank > 10;
  return (
    <svg className={styles.card} viewBox="0 0 100 140" role="img" aria-label={label} data-suit={card.suit}>
      <rect className={styles.paper} x="1" y="1" width="98" height="138" rx="7" />
      <rect className={styles.frame} x="5" y="5" width="90" height="130" rx="4" />
      <path className={styles.sheen} d="M5 92L95 44V135H5z" />
      <Corner card={card} />
      <g transform="rotate(180 50 70)">
        <Corner card={card} />
      </g>
      {court ? (
        <g className={styles.court}>
          <rect className={styles.courtBox} x="26" y="34" width="48" height="72" rx="3" />
          <path className={styles.courtLine} d="M26 47H74M26 93H74" />
          <text x="50" y="84" textAnchor="middle" fontSize="40" className={styles.courtRank}>
            {rankText(card.rank)}
          </text>
          <Pip suit={card.suit} x={45} y={36} size={9} />
          <Pip suit={card.suit} x={45} y={95} size={9} />
        </g>
      ) : (
        <g className={styles.pip}>
          <circle className={styles.ring} cx="50" cy="70" r="24" />
          <Pip suit={card.suit} x={34} y={54} size={32} />
        </g>
      )}
    </svg>
  );
}

/** The back of a card: a framed field of crossing lines round a diamond. */
export function CardBack() {
  const weave = `play-weave-${useId().replace(/[^\w-]/g, '')}`;
  return (
    <svg className={styles.card} viewBox="0 0 100 140" aria-hidden="true">
      <defs>
        <pattern id={weave} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <path className={styles.weave} d="M0 0V8" />
        </pattern>
      </defs>
      <rect className={styles.back} x="1" y="1" width="98" height="138" rx="7" />
      <rect x="8" y="8" width="84" height="124" rx="3" fill={`url(#${weave})`} />
      <rect className={styles.backFrame} x="8" y="8" width="84" height="124" rx="3" />
      <path className={styles.backMark} d="M50 46l18 24-18 24-18-24z" />
      <path className={styles.backLine} d="M50 54l12 16-12 16-12-16z" />
    </svg>
  );
}
