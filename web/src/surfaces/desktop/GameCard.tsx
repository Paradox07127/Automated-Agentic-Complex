// The game's own playing cards from the app's game art (cards/gameUi.ts, face2d.json): a face is the game's face image, the card's suit
// art over it and the rank glyph in the suit's colour over that, as the game's card material stacks them; a back is its back image.
// An enhanced card takes the package's look for its enhance: its own face image under the tint, and its own back; where the look has
// the game's rainbow layer, a canvas over the layers draws the whole card as the game's material does (cards/cardRainbow.ts).
import { useRef, type CSSProperties } from 'react';
import type { CardFaces, CardStyle } from '../../bridge';
import type { Enh, WireCard } from './cards/api';
import { useCardRainbow } from './cards/cardRainbow';
import styles from './GameCard.module.css';

const cssColour = ([r, g, b, a]: readonly number[]) => `rgb(${Math.round(r! * 255)} ${Math.round(g! * 255)} ${Math.round(b! * 255)} / ${a})`;
const frame = (faces: CardFaces) => ({ '--w': faces.size[0], '--h': faces.size[1] }) as CSSProperties;

/** The whole card with the rainbow layer, over the DOM layers that stay under it for layout and readers. */
function Rainbow({ faces, look, card }: { faces: CardFaces; look: CardStyle; card?: WireCard }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useCardRainbow(ref, faces, look, card);
  return <canvas ref={ref} className={styles.rainbow} aria-hidden="true" />;
}

/** A face-up card in the game's proportion; `label` is its name for screen readers. */
export function GameCardFace({ card, faces, label }: { card: WireCard; faces: CardFaces; label: string }) {
  const rank = String(card.rank);
  const look = card.enh ? faces.enh?.[card.enh] : undefined;
  return (
    <span className={styles.card} role="img" aria-label={label} data-suit={card.suit} data-enh={look ? card.enh : undefined} style={frame(faces)}>
      <img className={styles.layer} src={look?.face ?? faces.face} alt="" draggable={false} />
      {look && <span className={styles.tint} style={{ '--tint': cssColour(look.tint) } as CSSProperties} />}
      <img className={styles.layer} src={faces.suit[card.suit][rank]} alt="" draggable={false} />
      <span className={styles.rank} style={{ '--glyph': `url("${faces.rank[rank]}")`, '--ink': cssColour(faces.rankColor[card.suit]) } as CSSProperties} />
      {look?.rainbow && <Rainbow faces={faces} look={look} card={card} />}
    </span>
  );
}

/** The back of a card in the game's proportion; an enhanced card's back when the package has its look. */
export function GameCardBack({ faces, enh }: { faces: CardFaces; enh?: Enh | null }) {
  const look = enh ? faces.enh?.[enh] : undefined;
  return (
    <span className={styles.card} aria-hidden="true" data-enh={look ? enh : undefined} style={frame(faces)}>
      <img className={styles.layer} src={look?.back ?? faces.back} alt="" draggable={false} />
      {look?.rainbow && <Rainbow faces={faces} look={look} />}
    </span>
  );
}
