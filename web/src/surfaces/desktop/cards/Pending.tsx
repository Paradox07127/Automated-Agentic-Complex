// The pop-up for the choice agentd waits for: a card pack (pick 1 of 3 for the deck, or none), a card change (one of 7 deck
// cards, then what to do to it), a relic's suit (with the deck's count of each and the last pick), a look at 3 cards to draw 1
// during play, and keep or throw away a drawn rewind card. Each answers with one `pick`; the seconds left run as agentd's do.
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { ChangeOption, Choice, Suit, WireCard, WirePending } from '../../../pages/play/api';
import { rankText } from '../../../pages/play/Card';
import { SUITS } from '../../../pages/play/model';
import { changes } from '../../../pages/play/shop';
import { Btn } from '../../../ui';
import { entryOf, ItemIcon, SuitPip, TableCard } from './art';
import styles from './Pending.module.css';

export interface PendingProps {
  pending: WirePending;
  /** The user's deck: a card change names its cards by index into it. */
  deck: WireCard[];
  faces: CardFaces | null;
  left: number | null;
  busy: boolean;
  onPick: (choice: Choice) => void;
}

export function Pending(p: PendingProps) {
  switch (p.pending.kind) {
    case 'pack':
      return <PickCard {...p} offer={p.pending.offer} kind="pack" />;
    case 'peek':
      return <PickCard {...p} offer={p.pending.offer} kind="peek" />;
    case 'change':
      return <Change {...p} pending={p.pending} />;
    case 'suit':
      return <PickSuit {...p} pending={p.pending} />;
    case 'rewind':
      return <Rewind {...p} card={p.pending.card} />;
  }
}

/** The frame every pop-up shares: a title and its line, the seconds left, the body and the keys. */
function Frame({ kind, title, line, left, children, keys }: { kind: string; title: string; line: string; left: number | null; children: ReactNode; keys: ReactNode }) {
  const { t } = useTranslation('play');
  return (
    <div className={styles.scrim} data-region>
      <section className={styles.pop} role="dialog" aria-modal="true" aria-label={title} data-kind={kind}>
        <header className={styles.head}>
          <h2>{title}</h2>
          <p>{line}</p>
          {left != null && (
            <span className={styles.clock} role="timer" data-warn={left < 6 || undefined}>
              {t('countdown', { n: left })}
            </span>
          )}
        </header>
        {children}
        <footer className={styles.keys}>{keys}</footer>
      </section>
    </div>
  );
}

/** A card pack's 3 cards (one goes into the deck, or none) or a look at 3 cards (one is this draw). */
function PickCard({ offer, kind, faces, left, busy, onPick }: PendingProps & { offer: WireCard[]; kind: 'pack' | 'peek' }) {
  const { t } = useTranslation('play');
  const [at, setAt] = useState<number | null>(null);
  return (
    <Frame
      kind={kind}
      title={t(`pick.${kind}.title`)}
      line={t(`pick.${kind}.line`)}
      left={left}
      keys={
        <>
          {kind === 'pack' && (
            <Btn variant="ghost" disabled={busy} disabledReason={t('reason.busy')} onClick={() => onPick(null)}>
              {t('pick.skip')}
            </Btn>
          )}
          <Btn variant="primary" disabled={at == null || busy} disabledReason={busy ? t('reason.busy') : t('pick.chooseCard')} loading={busy} onClick={() => onPick(at)}>
            {t('pick.confirm')}
          </Btn>
        </>
      }
    >
      <ol className={styles.cards} data-count={offer.length}>
        {offer.map((c, i) => (
          <li key={i} data-picked={at === i || undefined}>
            <button type="button" aria-pressed={at === i} onClick={() => setAt(i)}>
              <TableCard card={c} faces={faces} />
            </button>
          </li>
        ))}
      </ol>
    </Frame>
  );
}

/** A card change: one of 7 deck cards, then one of the change's options; an option that would not change the card is off. */
function Change({ pending, deck, faces, left, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'change' }> }) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const [card, setCard] = useState<number | null>(null);
  const [option, setOption] = useState<number | null>(null);
  const chosen = card != null ? deck[card] : undefined;
  const usable = (o: ChangeOption) => !chosen || changes(o, chosen);
  const ready = card != null && option != null && usable(pending.options[option]!);
  const name = entryOf(art, 'change', pending.change)?.name ?? t('shop.kind.change');
  const picked = option != null ? pending.options[option] : undefined;
  const counts = SUITS.map((s) => [s, deck.filter((c) => c.suit === s).length] as const);
  return (
    <Frame
      kind="change"
      title={name}
      line={t('pick.change.line')}
      left={left}
      keys={
        <>
          <Btn variant="ghost" disabled={busy} disabledReason={t('reason.busy')} onClick={() => onPick(null)}>
            {t('pick.skip')}
          </Btn>
          <Btn variant="primary" disabled={!ready || busy} disabledReason={busy ? t('reason.busy') : t('pick.change.need')} loading={busy} onClick={() => onPick({ card: card!, option: option! })}>
            {t('pick.confirm')}
          </Btn>
        </>
      }
    >
      <div className={styles.change}>
        <div className={styles.options} role="radiogroup" aria-label={t('pick.change.options')}>
          {pending.options.map((o, i) => (
            <button key={i} type="button" role="radio" aria-checked={option === i} disabled={!usable(o)} title={usable(o) ? undefined : t('pick.change.same')} onClick={() => setOption(i)}>
              <span>{optionText(o, art, t)}</span>
              <OptionMark o={o} art={art} />
            </button>
          ))}
          {picked && <p className={styles.optionDesc}>{optionDesc(picked, art) ?? optionText(picked, art, t)}</p>}
        </div>
        <div className={styles.side}>
          <ol className={styles.cards} data-count={pending.cards.length} aria-label={t('pick.change.cards')}>
            {pending.cards.map((index) => {
              const c = deck[index];
              return (
                c && (
                  <li key={index} data-picked={card === index || undefined}>
                    <button type="button" aria-pressed={card === index} onClick={() => setCard(index)}>
                      <TableCard card={c} faces={faces} />
                    </button>
                  </li>
                )
              );
            })}
          </ol>
          <p className={styles.counts}>
            <span>{t('pick.deckNow')}</span>
            {counts.map(([s, n]) => (
              <span key={s} className={styles.count}>
                <SuitPip suit={s} />
                {n}
              </span>
            ))}
          </p>
        </div>
      </div>
    </Frame>
  );
}

type T = ReturnType<typeof useTranslation<'play'>>['t'];

/** An option in our words; an enhance by the package's name for it. */
function optionText(o: ChangeOption, art: CardFaces['shop'] | null, t: T): string {
  if (o.type === 'suit') return t('pick.option.suit', { suit: t(`suit.${o.value}`) });
  if (o.type === 'rank') return t('pick.option.rank', { rank: rankText(o.value) });
  if (o.type === 'delete') return t('pick.option.delete');
  const name = art?.enhances[o.value]?.name;
  return name ? t('pick.option.enh', { name }) : t('pick.option.enhPlain');
}

/** The package's words for an enhance option; null for the others. */
function optionDesc(o: ChangeOption, art: CardFaces['shop'] | null): string | null {
  return o.type === 'enh' ? (art?.enhances[o.value]?.desc ?? null) || null : null;
}

function OptionMark({ o, art }: { o: ChangeOption; art: CardFaces['shop'] | null }) {
  if (o.type === 'suit') return <SuitPip suit={o.value} />;
  if (o.type === 'rank') return <b aria-hidden="true">{rankText(o.value)}</b>;
  if (o.type === 'delete') return <i className={styles.cross} aria-hidden="true" />;
  return (
    <span className={styles.optionIcon}>
      <ItemIcon entry={art?.enhances[o.value] ?? null} kind="effect" />
    </span>
  );
}

/** A relic's suit: the four suits with the deck's count of each, and the last pick. */
function PickSuit({ pending, faces, left, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'suit' }> }) {
  const { t } = useTranslation('play');
  const [suit, setSuit] = useState<Suit | null>(null);
  const relic = entryOf(faces?.shop, 'relic', pending.relic);
  return (
    <Frame
      kind="suit"
      title={t('pick.suit.title')}
      line={relic?.name ?? t('shop.kind.relic')}
      left={left}
      keys={
        <Btn variant="primary" disabled={!suit || busy} disabledReason={busy ? t('reason.busy') : t('pick.suit.need')} loading={busy} onClick={() => onPick(suit)}>
          {t('pick.confirm')}
        </Btn>
      }
    >
      <div className={styles.suitRelic}>
        <span className={styles.relicIcon}>
          <ItemIcon entry={relic} kind="relic" />
        </span>
        {relic?.desc && <p>{relic.desc}</p>}
      </div>
      <div className={styles.suits} role="radiogroup" aria-label={t('pick.suit.title')}>
        {SUITS.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={suit === s} data-last={pending.last === s || undefined} onClick={() => setSuit(s)}>
            <SuitPip suit={s} />
            <span>{t(`suit.${s}`)}</span>
            <small>{t('pick.suit.count', { n: pending.counts[s] ?? 0 })}</small>
          </button>
        ))}
      </div>
      {pending.last && <p className={styles.last}>{t('pick.suit.last', { suit: t(`suit.${pending.last}`) })}</p>}
    </Frame>
  );
}

/** A drawn rewind card: keep it in the hand or throw it away. */
function Rewind({ card, faces, left, busy, onPick }: PendingProps & { card: WireCard }) {
  const { t } = useTranslation('play');
  return (
    <Frame
      kind="rewind"
      title={t('pick.rewind.title')}
      line={t('pick.rewind.line')}
      left={left}
      keys={
        <>
          <Btn variant="ghost" disabled={busy} disabledReason={t('reason.busy')} onClick={() => onPick('discard')}>
            {t('pick.rewind.discard')}
          </Btn>
          <Btn variant="primary" disabled={busy} disabledReason={t('reason.busy')} loading={busy} onClick={() => onPick('keep')}>
            {t('pick.rewind.keep')}
          </Btn>
        </>
      }
    >
      <ol className={styles.cards} data-count={1}>
        <li>
          <span className={styles.still}>
            <TableCard card={card} faces={faces} />
          </span>
        </li>
      </ol>
    </Frame>
  );
}
