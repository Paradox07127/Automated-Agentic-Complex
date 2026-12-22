// What one of the user's relics just did, at the top left as the game reports it: the relic's icon and name, the package's
// line under it, then one row per effect with its type's icon and value. Her relics act without a report, as in the game.
// Each report stays a moment; several from one step follow one another.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ShopArt } from '../../../bridge';
import type { WireEffect, WireGame } from './api';
import { entryOf, ItemIcon } from './art';
import styles from './Panels.module.css';

/** How long one report stays. */
const REPORT_MS = 2600;
const COUNTED = new Set<WireEffect['type']>(['cap', 'points', 'extra', 'gold', 'hp']);

interface Report {
  key: number;
  relic: string;
  effects: WireEffect[];
}

/** `held`: a choice panel covers the report's place; the queue waits until it closes. */
export function EffectReport({ game, art, held }: { game: WireGame | null; art: ShopArt | null; held: boolean }) {
  const { t } = useTranslation('play');
  const [queue, setQueue] = useState<Report[]>([]);
  const seen = useRef('');
  const next = useRef(0);
  useEffect(() => {
    if (!game) return;
    // A read of the same step brings the same events: they were reported already.
    const stamp = JSON.stringify([game.round, game.turn, game.phase, game.events]);
    if (stamp === seen.current) return;
    seen.current = stamp;
    const mine = game.events.filter((e) => e.type === 'relic' && e.side === 'user' && e.relic);
    if (mine.length) setQueue((q) => [...q, ...mine.map((e) => ({ key: next.current++, relic: e.relic!, effects: e.effects ?? [] }))]);
  }, [game]);
  const head = held ? undefined : queue[0];
  useEffect(() => {
    if (!head) return;
    const timer = setTimeout(() => setQueue((q) => q.slice(1)), REPORT_MS);
    return () => clearTimeout(timer);
  }, [head]);
  if (!head) return null;
  const relic = entryOf(art, 'relic', head.relic);
  return (
    <section key={head.key} className={styles.report} role="status" aria-label={t('effect.title')}>
      <span className={styles.reportIcon}>
        <ItemIcon entry={relic} kind="relic" />
      </span>
      <div className={styles.reportHead}>
        <b>{relic?.name ?? t('shop.kind.relic')}</b>
        {art?.report && <small>{art.report}</small>}
      </div>
      <ul className={styles.effects}>
        {head.effects.map((e, i) => (
          <li key={i}>
            <span className={styles.effectIcon}>
              <ItemIcon entry={art?.effects[e.type] ? { name: '', desc: '', icon: art.effects[e.type]! } : null} kind="effect" />
            </span>
            <span>{effectText(e, art, t)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type T = ReturnType<typeof useTranslation<'play'>>['t'];

function effectText(e: WireEffect, art: ShopArt | null, t: T): string {
  if (COUNTED.has(e.type) && typeof e.value === 'number') {
    const v = e.value > 0 ? `+${e.value}` : String(e.value);
    return t(`effect.${e.type as 'cap' | 'points' | 'extra' | 'gold' | 'hp'}`, { v });
  }
  if (e.type === 'enh' && typeof e.value === 'object' && e.value?.enh) {
    const name = art?.enhances[e.value.enh]?.name;
    if (name) return t('effect.enhNamed', { name });
  }
  return t(`effect.${e.type}`, { v: '' }).trim();
}
