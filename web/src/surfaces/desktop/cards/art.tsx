// What the shop and its pop-ups draw for agentd's ids and cards: the package's names and icons when it has them, our own
// words and drawn marks when not, and a card as the game's 2D card or our drawn one.
import type { CardFaces, ShopArt, ShopEntry } from '../../../bridge';
import { tKey } from '../../../i18n';
import type { WireCard } from '../../../pages/play/api';
import { CardBack, CardFace, rankText, SuitMark } from '../../../pages/play/Card';
import { GameCardBack, GameCardFace } from '../GameCard';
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

/** 金块: a drawn coin. */
export function Coin() {
  return <span className={styles.coin} aria-hidden="true" />;
}

/** A card face up: the room's art once it is there, our drawn card until then. */
export function TableCard({ card, faces }: { card: WireCard; faces: CardFaces | null }) {
  const label = tKey('play:aria.card', { suit: tKey(`play:suit.${card.suit}`), rank: rankText(card.rank) });
  return faces ? <GameCardFace card={card} faces={faces} label={label} /> : <CardFace card={card} label={label} />;
}

/** A card face down; an enhanced one shows its enhance's back. */
export function TableBack({ card, faces }: { card?: WireCard; faces: CardFaces | null }) {
  return faces ? <GameCardBack faces={faces} enh={card?.enh} /> : <CardBack />;
}

/** A suit's figure in its colour. */
export function SuitPip({ suit }: { suit: WireCard['suit'] }) {
  return <SuitMark suit={suit} className={styles.pip} />;
}
