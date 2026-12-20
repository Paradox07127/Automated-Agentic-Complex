// The choice agentd waits for, laid out as the game's choice panels: the white title card at the top left, the clock at the
// top middle, 放弃 as the red key at the top right and 确认选择 as the big block at the lower right. A card pack's 3 cards
// (请选择1张牌放入牌库), a card change (卡牌变化（N选1）: its options down the left, the picked one's figure and words in the middle,
// the deck cards it may change at the right over the deck's count by suit), a relic's suit, a look at 3 cards to draw 1 during
// play (选择卡牌), and keep or discard a drawn rewind card (附术卡牌·回溯). Each answers with one `pick`.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces } from '../../../bridge';
import type { ChangeOption, Choice, Suit, WireCard, WirePending } from './api';
import { rankText } from './Card';
import { changes } from './shop';
import { entryOf, ItemIcon, SuitFigure, TableCard } from './art';
import { hud } from './gameUi';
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

/** The suits in the game's order for a choice and a deck's count: ♠ ♥ ♣ ♦. */
const GAME_SUITS: readonly Suit[] = ['spades', 'hearts', 'clubs', 'diamonds'];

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

/** A key of the panel: `skip` the red one at the top right, `go` the big block at the lower right (yellow once it can be
 *  pressed), `alt` a dark block beside it. `off` says why it cannot be pressed now. */
interface KeySpec {
  tone: 'skip' | 'go' | 'alt';
  label: string;
  off: string | null;
  onPress: () => void;
}

function Key({ k, busy }: { k: KeySpec; busy: boolean }) {
  return (
    <span className={styles.key} data-tone={k.tone} data-ready={k.off == null || undefined}>
      <button type="button" aria-disabled={k.off != null || undefined} aria-busy={busy || undefined} title={k.off ?? undefined} onClick={() => k.off == null && k.onPress()}>
        {k.tone === 'skip' && <i className={styles.arrow} aria-hidden="true" />}
        {k.tone === 'go' && <img src={hud('icon_shopmain_8_1')} alt="" draggable={false} />}
        <span>{k.label}</span>
      </button>
    </span>
  );
}

/** A dialog's element: its first enabled control takes focus as it opens, and the control that had focus before gets it back
 *  as it closes. */
export function useDialogFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    return () => {
      if (back?.isConnected) back.focus();
    };
  }, []);
  return ref;
}

/** The frame every panel shares: the title card and its line, the seconds left, the body and the keys. */
function Frame({ kind, title, line, left, busy, children, keys }: {
  kind: string; title: string; line: string; left: number | null; busy: boolean; children: ReactNode; keys: KeySpec[];
}) {
  const { t } = useTranslation('play');
  const ref = useDialogFocus<HTMLElement>();
  return (
    <div className={styles.scrim} data-region>
      <section ref={ref} className={styles.pop} role="dialog" aria-modal="true" aria-label={title} data-kind={kind}>
        <header className={styles.head}>
          <h2>{title}</h2>
          <p>{line}</p>
        </header>
        {left != null && (
          <span className={styles.clock} role="timer" aria-label={t('countdown', { n: left })} data-warn={left < 6 || undefined}>
            <img src={hud('deco_card_game_hud_33_1')} alt="" draggable={false} />
            <b aria-hidden="true">{left}</b>
          </span>
        )}
        <div className={styles.body}>{children}</div>
        <footer className={styles.keys}>
          {keys
            .filter((k) => k.tone !== 'skip')
            .map((k) => (
              <Key key={k.label} k={k} busy={busy} />
            ))}
        </footer>
        {/* Outside the keys' box, so the panel places it; after the choice in the tab order. */}
        {keys
          .filter((k) => k.tone === 'skip')
          .map((k) => (
            <Key key={k.label} k={k} busy={busy} />
          ))}
      </section>
    </div>
  );
}

/** A card pack's 3 cards (one goes into the deck, or none) or a look at 3 cards (one is this draw). */
function PickCard({ offer, kind, faces, left, busy, onPick }: PendingProps & { offer: WireCard[]; kind: 'pack' | 'peek' }) {
  const { t } = useTranslation('play');
  const [at, setAt] = useState<number | null>(null);
  const confirm: KeySpec = { tone: 'go', label: t('pick.confirm'), off: busy ? t('reason.busy') : at == null ? t('pick.chooseCard') : null, onPress: () => onPick(at) };
  const skip: KeySpec = { tone: 'skip', label: t('pick.skip'), off: busy ? t('reason.busy') : null, onPress: () => onPick(null) };
  return (
    <Frame kind={kind} title={t(`pick.${kind}.title`)} line={t(`pick.${kind}.line`, { n: 1 })} left={left} busy={busy} keys={kind === 'pack' ? [skip, confirm] : [confirm]}>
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

/** A card change: one of its options down the left, then one of the deck cards; an option that would not change the picked
 *  card is off. */
function Change({ pending, deck, faces, left, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'change' }> }) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const [card, setCard] = useState<number | null>(null);
  const [option, setOption] = useState<number | null>(null);
  const chosen = card != null ? deck[card] : undefined;
  const usable = (o: ChangeOption) => !chosen || changes(o, chosen);
  const ready = card != null && option != null && usable(pending.options[option]!);
  const picked = option != null ? pending.options[option] : undefined;
  const counts = GAME_SUITS.map((s) => [s, deck.filter((c) => c.suit === s).length] as const);
  const keys: KeySpec[] = [
    { tone: 'skip', label: t('pick.skip'), off: busy ? t('reason.busy') : null, onPress: () => onPick(null) },
    { tone: 'go', label: t('pick.confirm'), off: busy ? t('reason.busy') : !ready ? t('pick.change.need') : null, onPress: () => onPick({ card: card!, option: option! }) },
  ];
  return (
    <Frame kind="change" title={t('pick.change.title', { n: pending.options.length })} line={t('pick.change.line')} left={left} busy={busy} keys={keys}>
      <div className={styles.options} role="radiogroup" aria-label={t('pick.change.options')}>
        {pending.options.map((o, i) => (
          <button key={i} type="button" role="radio" aria-checked={option === i} disabled={!usable(o)} title={usable(o) ? undefined : t('pick.change.same')} onClick={() => setOption(i)}>
            <span>{optionText(o, art, t)}</span>
            <OptionMark o={o} art={art} />
          </button>
        ))}
      </div>
      {picked && (
        <div className={styles.optionDesc}>
          <span className={styles.optionBig}>
            <OptionMark o={picked} art={art} />
          </span>
          <b>{optionText(picked, art, t)}</b>
          {optionDesc(picked, art) && <p>{optionDesc(picked, art)}</p>}
        </div>
      )}
      <ol className={styles.cards} data-count={pending.cards.length} aria-label={t('pick.change.cards')}>
        {pending.cards.map((index) => {
          const c = deck[index];
          return (
            c && (
              <li key={index} data-picked={card === index || undefined}>
                <button
                  type="button"
                  aria-pressed={card === index}
                  onClick={() => {
                    setCard(index);
                    if (option != null && !changes(pending.options[option]!, c)) setOption(null);
                  }}
                >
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
            <SuitFigure suit={s} label={t(`suit.${s}`)} />
            {n}
          </span>
        ))}
      </p>
    </Frame>
  );
}

type T = ReturnType<typeof useTranslation<'play'>>['t'];

/** An option in the game's words (变为黑桃); an enhance by the package's name for it. */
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

/** An option's figure on the game's white diamond: the suit, the rank, the bin or the enhance's icon. */
function OptionMark({ o, art }: { o: ChangeOption; art: CardFaces['shop'] | null }) {
  return (
    <span className={styles.mark} aria-hidden="true">
      {o.type === 'suit' ? (
        <SuitFigure suit={o.value} />
      ) : o.type === 'rank' ? (
        <b>{rankText(o.value)}</b>
      ) : o.type === 'delete' ? (
        <img src={hud('icon_card_change_09')} alt="" draggable={false} />
      ) : (
        <ItemIcon entry={art?.enhances[o.value] ?? null} kind="effect" />
      )}
    </span>
  );
}

/** A relic's suit: the four suits with the deck's count of each, and the last pick. */
function PickSuit({ pending, faces, left, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'suit' }> }) {
  const { t } = useTranslation('play');
  const [suit, setSuit] = useState<Suit | null>(null);
  const relic = entryOf(faces?.shop, 'relic', pending.relic);
  const keys: KeySpec[] = [{ tone: 'go', label: t('pick.confirm'), off: busy ? t('reason.busy') : !suit ? t('pick.suit.need') : null, onPress: () => onPick(suit) }];
  return (
    <Frame kind="suit" title={t('pick.suit.title')} line={relic?.name ?? t('shop.kind.relic')} left={left} busy={busy} keys={keys}>
      <div className={styles.suitRelic}>
        <span className={styles.relicIcon}>
          <ItemIcon entry={relic} kind="relic" />
        </span>
        {relic?.desc && <p>{relic.desc}</p>}
      </div>
      <div className={styles.suits} role="radiogroup" aria-label={t('pick.suit.title')}>
        {GAME_SUITS.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={suit === s} data-last={pending.last === s || undefined} onClick={() => setSuit(s)}>
            <SuitFigure suit={s} />
            <span>{t(`suit.${s}`)}</span>
            <small>{t('pick.suit.count', { n: pending.counts[s] ?? 0 })}</small>
          </button>
        ))}
      </div>
      {pending.last && <p className={styles.last}>{t('pick.suit.last', { suit: t(`suit.${pending.last}`) })}</p>}
    </Frame>
  );
}

/** A drawn rewind card: keep it in the hand or discard it. */
function Rewind({ card, faces, left, busy, onPick }: PendingProps & { card: WireCard }) {
  const { t } = useTranslation('play');
  const off = busy ? t('reason.busy') : null;
  const keys: KeySpec[] = [
    { tone: 'alt', label: t('pick.rewind.keep'), off, onPress: () => onPick('keep') },
    { tone: 'go', label: t('pick.rewind.discard'), off, onPress: () => onPick('discard') },
  ];
  return (
    <Frame kind="rewind" title={t('pick.rewind.title')} line={t('pick.rewind.line')} left={left} busy={busy} keys={keys}>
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
