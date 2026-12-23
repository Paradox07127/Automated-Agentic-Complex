// What the shop and its pop-ups draw for agentd's ids and cards: the package's names and icons when it has them, our own
// words and drawn marks when not, the game's gold icon, and a card as the game's 2D card, or its name in words when the app
// has no card art.
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { CardFaces, ShopArt, ShopEntry } from '../../../bridge';
import { tKey } from '../../../i18n';
import type { WireCard } from './api';
import { GameCardFace } from '../GameCard';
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
  return <img className={styles.coin} src={hud('icon_shopmain_15')} alt="" draggable={false} />;
}

/** A side's HP, one carrot a point; `cell` says how the i-th draws. */
export const Carrots = ({ max, cell }: { max: number; cell: (i: number) => string }) => Array.from({ length: max }, (_, i) => <i key={i} data-cell={cell(i)} />);

/** The game's clock; `children`: the words after the seconds, which then read as text. */
export function TableClock({ className, left, warnUnder, children }: { className: string | undefined; left: number | null; warnUnder: number; children?: ReactNode }) {
  const { t } = useTranslation('play');
  return (
    <span className={className} role="timer" aria-label={children || left == null ? undefined : t('countdown', { n: left })} data-warn={(left != null && left < warnUnder) || undefined}>
      <img src={hud('deco_card_game_hud_33_1')} alt="" draggable={false} />
      <b aria-hidden={!children || undefined}>{left ?? '—'}</b>
      {children}
    </span>
  );
}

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

/** A card face up: the game's 2D card, or without the app's card art its name in words on a blank card. */
export function TableCard({ card, faces }: { card: WireCard; faces: CardFaces | null }) {
  const label = cardLabel(card, faces);
  return faces ? <GameCardFace card={card} faces={faces} label={label} /> : <span className={styles.named}>{label}</span>;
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
