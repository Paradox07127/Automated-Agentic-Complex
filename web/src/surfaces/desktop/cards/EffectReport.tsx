// What a relic just did, at the top left: anyone's at the table, only the user's in the shop, as in the game. Several from one step
// follow one another.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ShopArt } from '../../../bridge';
import type { WireEffect, WireGame } from './api';
import { entryOf, ItemIcon } from './art';
import styles from './Panels.module.css';

/** How long one report stays. */
const REPORT_MS = 2600;

interface Report {
  key: number;
  relic: string;
  side: string;
  effects: WireEffect[];
}

/** `held`: a choice panel covers the report's place; the queue waits until it closes. */
export function EffectReport({ game, art, held, names }: { game: WireGame | null; art: ShopArt | null; held: boolean; names: Record<string, { name: string }> }) {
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
    const mine = game.events.filter((e) => e.type === 'relic' && e.relic && (e.side === 'user' || game.phase !== 'shop'));
    if (mine.length) setQueue((q) => [...q, ...mine.map((e) => ({ key: next.current++, relic: e.relic!, side: e.side!, effects: e.effects ?? [] }))]);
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
        <b>{head.side === 'user' ? '' : `${names[head.side]?.name} · `}{relic?.name ?? t('shop.kind.relic')}</b>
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
  const { type, value } = e;
  if (typeof value === 'number') return t(`effect.${type}`, { v: value > 0 ? `+${value}` : value }).trim();
  const name = type === 'enh' && value?.enh ? art?.enhances[value.enh]?.name : undefined;
  return name ? t('effect.enhNamed', { name }) : t(`effect.${type}`, { v: '' }).trim();
}
