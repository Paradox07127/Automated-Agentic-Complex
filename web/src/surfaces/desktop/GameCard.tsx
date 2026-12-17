// The game's own playing cards from the table room's package (cards.onFaces): a face is the game's face image, the card's suit
// art over it and the rank glyph in the suit's colour over that, as the game's card material stacks them; a back is its back image.
import type { CSSProperties } from 'react';
import type { CardFaces } from '../../bridge';
import type { WireCard } from '../../pages/play/api';
import styles from './GameCard.module.css';

const rgba = ([r, g, b, a]: readonly number[]) => `rgb(${Math.round(r! * 255)} ${Math.round(g! * 255)} ${Math.round(b! * 255)} / ${a})`;
const frame = (faces: CardFaces) => ({ '--w': faces.size[0], '--h': faces.size[1] }) as CSSProperties;

/** A face-up card in the game's proportion; `label` is its name for screen readers. */
export function GameCardFace({ card, faces, label }: { card: WireCard; faces: CardFaces; label: string }) {
  const rank = String(card.rank);
  return (
    <span className={styles.card} role="img" aria-label={label} data-suit={card.suit} style={frame(faces)}>
      <img className={styles.layer} src={faces.face} alt="" draggable={false} />
      <img className={styles.layer} src={faces.suit[card.suit][rank]} alt="" draggable={false} />
      <span className={styles.rank} style={{ '--glyph': `url("${faces.rank[rank]}")`, '--ink': rgba(faces.rankColor[card.suit]) } as CSSProperties} />
    </span>
  );
}

/** The back of a card in the game's proportion. */
export function GameCardBack({ faces }: { faces: CardFaces }) {
  return (
    <span className={styles.card} aria-hidden="true" style={frame(faces)}>
      <img className={styles.layer} src={faces.back} alt="" draggable={false} />
    </span>
  );
}
