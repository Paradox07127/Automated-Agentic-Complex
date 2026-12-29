// What the shop and its pop-ups draw for agentd's ids and cards: the package's names and icons when it has them, our own
// words and drawn marks when not, the game's gold icon, and a card as the game's 2D card, or its name in words when the app
// has no card art.
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces, ShopArt, ShopEntry } from '../../../bridge';
import { tKey } from '../../../i18n';
import type { WireCard } from './api';
import { GameCardFace, JokerFace } from '../GameCard';
import { hud } from './gameUi';
import styles from './art.module.css';

const RANK = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export const rankText = (rank: number) => RANK[rank]!;

/** The package's entry for a relic, pack or change id; null when the catalogue has none. */
export function entryOf(art: ShopArt | null | undefined, kind: 'relic' | 'pack' | 'change', id: string | null): ShopEntry | null {
  if (!art || id === null) return null;
  return (kind === 'relic' ? art.relics[id] : art.goods[id]) ?? null;
}

/** A relic that takes no slot, as agentd lists them for the side. */
export const isExtra = (slotless: readonly string[], id: string | null) => id !== null && slotless.includes(id);

/** The package's icon, or a drawn frame with the kind's mark. */
export function ItemIcon({ entry, kind }: { entry: ShopEntry | null; kind: 'relic' | 'pack' | 'change' | 'effect' }) {
  return entry?.icon ? (
    <img className={styles.icon} src={entry.icon} alt="" draggable={false} />
  ) : (
    <span className={styles.mark} data-kind={kind} aria-hidden="true" />
  );
}

/** 巫术金块: the game's gold icon. */
export function Coin() {
  return <span className={styles.coin} aria-hidden="true"><i style={{ '--coin': `url("${hud('icon_shopmain_15')}")` } as CSSProperties} /></span>;
}

/** A side's HP, one carrot a point; `cell` says how the i-th draws. */
export const Carrots = ({ max, cell }: { max: number; cell: (i: number) => string }) => Array.from({ length: max }, (_, i) => <i key={i} data-cell={cell(i)} />);

/** A key of the shop or of a choice; `name`: its name for a reader when the label is not all of it; `off`: why it cannot be pressed now. */
export function GameKey({ label, name, busy, off, onPress, children }: {
  label: string; name?: string; busy: boolean; off: string | null; onPress: () => void; children?: ReactNode;
}) {
  return (
    <button type="button" aria-label={name} aria-disabled={off != null || undefined} aria-busy={busy || undefined} title={off ?? undefined} onClick={() => off == null && onPress()}>
      {children}
      <span>{label}</span>
    </button>
  );
}

/** A card's name for a reader and for the text without card art: suit and rank, its enhance's name when the package has
 *  one, and whether it is temporary. */
export function cardLabel(card: WireCard, faces: CardFaces | null): string {
  const plain = tKey('play:aria.card', { suit: tKey(`play:suit.${card.suit}`), rank: rankText(card.rank) });
  const enh = card.enh ? faces?.shop.enhances[card.enh]?.name : undefined;
  const named = enh ? tKey('play:aria.cardEnh', { card: plain, enh }) : plain;
  return card.temp ? tKey('play:aria.cardTemp', { card: named }) : named;
}

/** What pointing at a card in a hand says: its name, what it counts and what its enhancement does. */
export function cardTip(card: WireCard, faces: CardFaces | null): string {
  const points = card.rank === 1 ? tKey('play:cardTip.ace') : tKey('play:cardTip.points', { n: Math.min(card.rank, 10) });
  return [cardLabel(card, faces), points, card.enh && faces?.shop.enhances[card.enh]?.desc].filter(Boolean).join(' · ');
}

/** A card face up: the game's 2D card, or without the app's card art its name in words on a blank card. `tip`: pointing at it says what it counts in twenty-one. */
export function TableCard({ card, faces, tip = true }: { card: WireCard; faces: CardFaces | null; tip?: boolean }) {
  const label = cardLabel(card, faces);
  return faces ? <span className={styles.tipped} title={tip ? cardTip(card, faces) : undefined}><GameCardFace card={card} faces={faces} label={label} /></span> : <span className={styles.named}>{label}</span>;
}

export function JokerCard({ big, faces }: { big: boolean; faces: CardFaces | null }) {
  const { t } = useTranslation('play');
  const label = t(big ? 'ddz.high' : 'ddz.low');
  return faces ? <JokerFace big={big} faces={faces} label={label} /> : <span className={styles.named}>{label}</span>;
}

/** The game's big suit figures (white), by suit. */
const SUIT_FIGURE: Readonly<Record<WireCard['suit'], string>> = { spades: 'icon_info_20', diamonds: 'icon_info_21', clubs: 'icon_info_22', hearts: 'icon_info_23' };

/** A suit as the game's figure, black or pink; `label` names it for a reader. */
export function SuitFigure({ suit, label }: { suit: WireCard['suit']; label?: string | undefined }) {
  return (
    <i
      className={styles.figure}
      data-suit={suit}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ '--figure': `url("${hud(SUIT_FIGURE[suit])}")` } as CSSProperties}
    />
  );
}
