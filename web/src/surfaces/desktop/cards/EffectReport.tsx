// What a relic, a drawn enhance or a changed card just did, at the top left: anyone's at the table, only the user's in the shop,
// as in the game. Several from one step follow one another, faster when many wait.
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces, ShopArt, ShopEntry } from '../../../bridge';
import type { WireCard, WireEffect, WireEvent, WireGame } from './api';
import { entryOf, ItemIcon, TableCard } from './art';
import styles from './Panels.module.css';

/** How long one report stays, and how short it may get so that a long queue still shows before the step is over. */
const REPORT_MS = 2600;
const REPORT_MIN_MS = 900;
const QUEUE_MS = 8000;

const REPORTED = new Set(['relic', 'enhanced', 'card_gain', 'card_change']);

interface Report {
  key: number;
  side: string;
  event: WireEvent;
}

/** `held`: a choice panel covers the report's place; the queue waits until it closes. */
export function EffectReport({ game, faces, held, names }: { game: WireGame | null; faces: CardFaces | null; held: boolean; names: Record<string, { name: string }> }) {
  const { t } = useTranslation('play');
  const [queue, setQueue] = useState<Report[]>([]);
  const seen = useRef('');
  const next = useRef(0);
  /** When the round's summary ends and takes the reports with it; Infinity outside one. */
  const ends = useRef(Infinity);
  useEffect(() => {
    if (!game) return;
    // A read of the same step brings the same events: they were reported already.
    const stamp = JSON.stringify([game.round, game.turn, game.phase, game.events]);
    if (stamp === seen.current) return;
    seen.current = stamp;
    ends.current = game.settle_left_s == null ? Infinity : Date.now() + game.settle_left_s * 1000;
    const mine = game.events.filter((e) => REPORTED.has(e.type) && (e.side === 'user' || game.phase !== 'shop'));
    // The shop opening leaves what the round still had to tell behind.
    const stale = game.events.some((e) => e.type === 'shop_start');
    if (stale || mine.length) setQueue((q) => [...(stale ? [] : q), ...mine.map((event) => ({ key: next.current++, side: event.side!, event }))]);
  }, [game]);
  const head = held ? undefined : queue[0];
  const waiting = useRef(0);
  waiting.current = queue.length;
  useEffect(() => {
    if (!head) return;
    const timer = setTimeout(() => setQueue((q) => q.slice(1)), Math.max(REPORT_MIN_MS, Math.min(REPORT_MS, Math.min(QUEUE_MS, ends.current - Date.now()) / waiting.current)));
    return () => clearTimeout(timer);
  }, [head]);
  if (!head) return null;
  const art = faces?.shop ?? null;
  const { event } = head;
  const { icon, kind, title, lines } = told(event, art, t);
  return (
    <section key={head.key} className={styles.report} role="status" aria-label={t('effect.title')}>
      <span className={styles.reportIcon}>
        <ItemIcon entry={icon} kind={kind} />
      </span>
      <div className={styles.reportHead}>
        <b>{head.side === 'user' ? '' : `${names[head.side]?.name} · `}{title}</b>
      </div>
      <ul className={styles.effects}>
        {lines.map((line, i) => (
          <li key={i}>
            <span className={styles.effectIcon}>
              <ItemIcon entry={art?.effects[line.type] ? { name: '', desc: '', icon: art.effects[line.type]! } : null} kind="effect" />
            </span>
            <span>{line.text}</span>
            {line.cards.map((card, at) => (
              <span key={at} className={styles.effectCard}>
                <TableCard card={card} faces={faces} />
              </span>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

type T = ReturnType<typeof useTranslation<'play'>>['t'];

interface Line {
  type: string;
  text: string;
  cards: WireCard[];
}

/** An event's icon, title and lines: a relic by its name, an enhance by its own, a card of the shop as the deck's change. */
function told(event: WireEvent, art: ShopArt | null, t: T): { icon: ShopEntry | null; kind: 'relic' | 'change'; title: string; lines: Line[] } {
  if (event.type === 'relic') {
    const relic = entryOf(art, 'relic', event.relic ?? null);
    return { icon: relic, kind: 'relic', title: relic?.name ?? t('shop.kind.relic'), lines: (event.effects ?? []).map((e) => lineOf(e, art, t)) };
  }
  const card = event.card as WireCard;
  if (event.type === 'enhanced') {
    const enhance = (card.enh && art?.enhances[card.enh]) || null;
    const lines = (event.effects ?? []).map((e) => lineOf(e, art, t));
    return { icon: enhance, kind: 'change', title: enhance?.name ?? t('pick.option.enhPlain'), lines: [{ ...lines[0]!, cards: [card] }] };
  }
  const to = event.to as WireCard | null | undefined;
  const line: Line = event.type === 'card_gain'
    ? { type: 'gain', text: t('effect.gain'), cards: [card] }
    : to ? { type: 'rank', text: t('effect.change'), cards: [card, to] } : { type: 'delete', text: t('effect.delete'), cards: [card] };
  return { icon: null, kind: 'change', title: t('shop.kind.change'), lines: [line] };
}

function lineOf(e: WireEffect, art: ShopArt | null, t: T): Line {
  const { type, value } = e;
  if (type === 'choose_draw') return { type, text: t('effect.choose_draw'), cards: [] };
  if (typeof value === 'number') return { type, text: t(`effect.${type}`, { v: value > 0 ? `+${value}` : value }).trim(), cards: [] };
  const name = type === 'enh' && value?.enh ? art?.enhances[value.enh]?.name : undefined;
  return { type, text: name ? t('effect.enhNamed', { name }) : t(`effect.${type}`, { v: '' }).trim(), cards: value ? [value] : [] };
}
