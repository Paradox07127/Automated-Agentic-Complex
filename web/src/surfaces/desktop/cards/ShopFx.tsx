// What moves in the shop as the game moves it: the bubble a number's change pops, and the card a change or a pack shows before it
// goes back into the deck.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { WireCard, WireEvent } from './api';
import { TableCard } from './art';
import { hud } from './gameUi';
import styles from './ShopFx.module.css';

/** `+N` or `-N` beside a number as it changes, one bubble a change. */
export function ValueTip({ value }: { value: number }) {
  const last = useRef(value);
  const [tip, setTip] = useState({ delta: 0, n: 0 });
  useEffect(() => {
    const delta = value - last.current;
    last.current = value;
    if (delta) setTip((tip) => ({ delta, n: tip.n + 1 }));
  }, [value]);
  if (!tip.delta) return null;
  return (
    <span key={tip.n} className={styles.tip} style={{ '--bubble': `url("${hud('deco_card_game_hud_154')}")` } as CSSProperties} aria-hidden="true" onAnimationEnd={() => setTip({ delta: 0, n: tip.n })}>
      {tip.delta > 0 ? `+${tip.delta}` : tip.delta}
    </span>
  );
}

interface Shown {
  from: WireCard;
  /** The card it turns into; null: it is gone; undefined: it stays itself. */
  to?: WireCard | null | undefined;
}

/** The user's cards that changed or came into the deck in the last step, one at a time over the shop: out, turned over to
 *  what it is now, and back. */
export function CardChange({ events, faces }: { events: readonly WireEvent[]; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const [queue, setQueue] = useState<(Shown & { n: number })[]>([]);
  const seen = useRef('');
  const next = useRef(0);
  useEffect(() => {
    const stamp = JSON.stringify(events);
    if (stamp === seen.current) return;
    seen.current = stamp;
    const mine = events.filter((e) => e.side === 'user' && (e.type === 'card_change' || e.type === 'card_gain'));
    if (mine.length) setQueue((q) => [...q, ...mine.map((e) => ({ from: e.card!, to: e.to, n: next.current++ }))]);
  }, [events]);
  const head = queue[0];
  if (!head) return null;
  const { from, to } = head;
  return (
    <div key={head.n} className={styles.stage} data-gone={to === null || undefined} aria-hidden="true" onAnimationEnd={(e) => e.target === e.currentTarget && setQueue((q) => q.slice(1))}>
      <span className={styles.card} data-turns={to ? true : undefined}>
        <span className={styles.from}>
          <TableCard card={from} faces={faces} />
        </span>
        {to && (
          <span className={styles.to}>
            <TableCard card={to} faces={faces} />
          </span>
        )}
      </span>
      <p style={{ '--bar': `url("${hud('deco_card_game_hud_157')}")` } as CSSProperties}>{t(to === null ? 'effect.delete' : to ? 'effect.change' : 'effect.gain')}</p>
    </div>
  );
}
