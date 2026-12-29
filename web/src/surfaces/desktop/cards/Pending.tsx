// The choice agentd waits for, laid out as the game's choice panels. Each answers with one `pick`.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayFocus } from '../../../ui/Dialog';
import type { CardFaces, CardSuit } from '../../../bridge';
import type { ChangeOption, Choice, WireCard, WirePending } from './api';
import { entryOf, GameKey, ItemIcon, rankText, SuitFigure, TableCard } from './art';
import { hud, SUITS } from './gameUi';
import panel from './panel.module.css';
import styles from './Pending.module.css';
import shop from './ShopPanel.module.css';

interface PendingProps {
  pending: WirePending;
  /** The user's deck: a card change names its cards by index into it. */
  deck: WireCard[];
  /** The pack the user bought; null when this page did not see it. */
  pack: string | null;
  faces: CardFaces | null;
  busy: boolean;
  onPick: (choice: Choice) => void;
}

export function Pending(p: PendingProps) {
  switch (p.pending.kind) {
    case 'pack':
    case 'peek':
      return <PickCard {...p} offer={p.pending.offer} kind={p.pending.kind} />;
    case 'change':
      return <Change {...p} pending={p.pending} />;
    case 'suit':
      return <PickSuit {...p} pending={p.pending} />;
    case 'rewind':
      return <Rewind {...p} card={p.pending.card} />;
  }
}

/** A key of the panel: `skip` the red one at the top right, `go` the big block at the lower right (yellow once it can be
 *  pressed), `alt` a dark block beside it. `need` says what is still to pick. */
interface KeySpec {
  tone: 'skip' | 'go' | 'alt';
  label: string;
  need?: string | null;
  icon?: string;
  onPress: () => void;
}

function Key({ k, busy }: { k: KeySpec; busy: boolean }) {
  const { t } = useTranslation('play');
  const off = busy ? t('reason.busy') : (k.need ?? null);
  return (
    <span className={`${styles.key} ${{ skip: panel.quit, go: shop.buy, alt: `${shop.buy} ${panel.dark}` }[k.tone]}`} data-tone={k.tone} data-ready={(k.tone === 'go' && !off) || undefined}>
      <GameKey label={k.label} busy={busy} off={off} onPress={k.onPress}>
        {k.tone === 'skip' && <i className={styles.arrow} aria-hidden="true" />}
        {(k.icon || k.tone === 'go') && <img src={hud(k.icon ?? 'hud_checkmark')} alt="" draggable={false} />}
      </GameKey>
    </span>
  );
}

interface FrameProps {
  kind: string;
  title: string;
  line: string;
  busy: boolean;
  children: ReactNode;
  keys: KeySpec[];
}

function Frame(p: FrameProps) {
  const { t } = useTranslation('play');
  const [folded, setFolded] = useState(false);
  const unfold = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (folded) unfold.current!.focus({ preventScroll: true });
  }, [folded]);
  if (folded) return <button ref={unfold} type="button" className={styles.unfold} data-region onClick={() => setFolded(false)}>{t('pick.unfold')}</button>;
  return <Panel {...p} onFold={() => setFolded(true)} />;
}

/** Apart from Frame, so that it lets the keyboard go while it is folded. */
function Panel({ kind, title, line, busy, children, keys, onFold }: FrameProps & { onFold: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const trap = useOverlayFocus(ref, undefined);
  const { t } = useTranslation('play');
  return (
    <div className={styles.scrim} data-region>
      <section ref={ref} onKeyDown={trap} className={styles.pop} role="dialog" aria-modal="true" aria-label={title} data-kind={kind}>
        <header className={styles.head}>
          <h2>{title}</h2>
          <p>{line}</p>
        </header>
        <button type="button" className={styles.fold} onClick={onFold}>{t('pick.fold')}</button>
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
function PickCard({ offer, kind, pack, faces, busy, onPick }: PendingProps & { offer: WireCard[]; kind: 'pack' | 'peek' }) {
  const { t } = useTranslation('play');
  const [at, setAt] = useState<number | null>(null);
  const [opened, setOpened] = useState(kind !== 'pack');
  const icon = opened ? null : entryOf(faces?.shop, 'pack', pack ?? 'EnhancedCardPack')?.icon;
  const confirm: KeySpec = { tone: 'go', label: t('pick.confirm'), need: at == null ? t('pick.chooseCard') : null, onPress: () => onPick(at) };
  const skip: KeySpec = { tone: 'skip', label: t('pick.skip'), onPress: () => onPick(null) };
  return (
    <Frame kind={kind} title={t(`pick.${kind}.title`)} line={t(`pick.${kind}.line`, { n: 1 })} busy={busy} keys={kind === 'pack' ? [skip, confirm] : [confirm]}>
      {icon && <Unwrap icon={icon} />}
      <ol className={styles.cards} data-unwrapped={icon ? '' : undefined} onAnimationEnd={() => setOpened(true)}>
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

/** A bought pack tears open before its cards show, as the game opens it. */
function Unwrap({ icon }: { icon: string }) {
  return (
    <span className={styles.unwrap} aria-hidden="true">
      <img src={icon} alt="" draggable={false} />
      <img src={icon} alt="" draggable={false} />
    </span>
  );
}

/** Whether a card change's option would change `card`. */
function changes(option: ChangeOption, card: WireCard): boolean {
  if (option.type === 'suit') return card.suit !== option.value;
  if (option.type === 'enh') return card.enh !== option.value;
  return option.type === 'delete' || card.rank !== option.value;
}

/** A card change: one of its options down the left, then one of the deck cards; an option that would not change the picked
 *  card is off. */
function Change({ pending, deck, faces, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'change' }> }) {
  const { t } = useTranslation('play');
  const art = faces?.shop ?? null;
  const [card, setCard] = useState<number | null>(null);
  const [option, setOption] = useState<number | null>(null);
  const chosen = card != null ? deck[card] : undefined;
  const usable = (o: ChangeOption) => !chosen || changes(o, chosen);
  const picked = option != null ? pending.options[option] : undefined;
  const desc = picked && (changeOf(picked, art)?.desc || (picked.type === 'enh' && art?.enhances[picked.value]?.desc));
  const keys: KeySpec[] = [
    { tone: 'skip', label: t('pick.skip'), onPress: () => onPick(null) },
    { tone: 'go', label: t('pick.confirm'), need: card == null || option == null ? t('pick.change.need') : null, onPress: () => onPick({ card: card!, option: option! }) },
  ];
  return (
    <Frame kind="change" title={t('pick.change.title', { n: pending.options.length })} line={t('pick.change.line')} busy={busy} keys={keys}>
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
          {desc && <p>{desc}</p>}
        </div>
      )}
      <ol className={styles.cards} aria-label={t('pick.change.cards')}>
        {pending.cards.map((index) => {
          const c = deck[index]!;
          return (
            <li key={index} data-picked={card === index || undefined}>
              <button
                type="button"
                aria-pressed={card === index}
                onClick={() => {
                  setCard(index);
                  if (picked && !changes(picked, c)) setOption(null);
                }}
              >
                <TableCard card={c} faces={faces} />
              </button>
            </li>
          );
        })}
      </ol>
      <p className={styles.counts}>
        <span>{t('pick.deckNow')}</span>
        {SUITS.map((s) => (
          <span key={s} className={styles.count}>
            <SuitFigure suit={s} label={t(`suit.${s}`)} />
            {deck.filter((c) => c.suit === s).length}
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

/** The package's words and icon for an option. */
const changeOf = (o: ChangeOption, art: CardFaces['shop'] | null) => art?.changes[`${o.type}:${o.type === 'delete' ? 'delete' : o.value}`] ?? null;

/** An option's figure on the game's white diamond: the suit, the rank, the bin or the enhance's icon. */
function OptionMark({ o, art }: { o: ChangeOption; art: CardFaces['shop'] | null }) {
  const own = changeOf(o, art);
  return (
    <span className={styles.mark} aria-hidden="true">
      {own?.icon ? (
        <ItemIcon entry={own} kind="effect" />
      ) : o.type === 'suit' ? (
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
function PickSuit({ pending, faces, busy, onPick }: PendingProps & { pending: Extract<WirePending, { kind: 'suit' }> }) {
  const { t } = useTranslation('play');
  const [suit, setSuit] = useState<CardSuit | null>(null);
  const relic = entryOf(faces?.shop, 'relic', pending.relic);
  const keys: KeySpec[] = [{ tone: 'go', label: t('pick.confirm'), need: suit ? null : t('pick.suit.need'), onPress: () => onPick(suit) }];
  return (
    <Frame kind="suit" title={t('pick.suit.title')} line={relic?.name ?? t('shop.kind.relic')} busy={busy} keys={keys}>
      <div className={styles.suitRelic}>
        <span className={styles.relicIcon}>
          <ItemIcon entry={relic} kind="relic" />
        </span>
        {relic?.desc && <p>{relic.desc}</p>}
      </div>
      <div className={styles.suits} role="radiogroup" aria-label={t('pick.suit.title')}>
        {SUITS.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={suit === s} data-last={pending.last === s || undefined} onClick={() => setSuit(s)}>
            <TableCard card={{ rank: 1, suit: s, uid: 0, face_up: true, temp: false, enh: null }} faces={faces} />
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
function Rewind({ card, faces, busy, onPick }: PendingProps & { card: WireCard }) {
  const { t } = useTranslation('play');
  const keys: KeySpec[] = [
    { tone: 'alt', label: t('pick.rewind.discard'), icon: 'icon_card_game_hud_delete', onPress: () => onPick('discard') },
    { tone: 'go', label: t('pick.rewind.keep'), onPress: () => onPick('keep') },
  ];
  return (
    <Frame kind="rewind" title={t('pick.rewind.title')} line={t('pick.rewind.line')} busy={busy} keys={keys}>
      <ol className={styles.cards}>
        <li>
          <span className={styles.still}>
            <TableCard card={card} faces={faces} />
          </span>
        </li>
      </ol>
    </Frame>
  );
}
