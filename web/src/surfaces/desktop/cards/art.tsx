// What the shop and its pop-ups draw for agentd's ids and cards: the package's names and icons when it has them, our own
// words and drawn marks when not, the game's gold icon, and a card as the game's 2D card, or its name in words when the app
// has no card art.
import type { CSSProperties } from 'react';
import type { CardFaces, ShopArt, ShopEntry } from '../../../bridge';
import { tKey } from '../../../i18n';
import type { WireCard } from './api';
import { rankText, SuitMark } from './Card';
import { GameCardFace } from '../GameCard';
import { hud } from './gameUi';
import styles from './art.module.css';

/** The package's entry for a relic, pack or change id; null when the catalogue has none. */
export function entryOf(art: ShopArt | null | undefined, kind: 'relic' | 'pack' | 'change', id: string): ShopEntry | null {
  if (!art) return null;
  return (kind === 'relic' ? art.relics[id] : art.goods[id]) ?? null;
}

/** A relic that takes no slot, as the catalogue says. */
export const isExtra = (art: ShopArt | null | undefined, id: string) => art?.relics[id]?.extra === true;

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

/** A card face up: the game's 2D card, or without the app's card art its name in words on a blank card. */
export function TableCard({ card, faces }: { card: WireCard; faces: CardFaces | null }) {
  const label = tKey('play:aria.card', { suit: tKey(`play:suit.${card.suit}`), rank: rankText(card.rank) });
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

/** A suit's figure in its colour. */
export function SuitPip({ suit }: { suit: WireCard['suit'] }) {
  return <SuitMark suit={suit} className={styles.pip} />;
}
