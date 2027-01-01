// The game's own playing cards from the app's game art (cards/gameUi.ts), layered as the game's card material stacks them.
import { useRef, type CSSProperties } from 'react';
import type { CardEnh, CardFaces, CardStyle } from '../../bridge';
import type { WireCard } from './cards/api';
import { useCardLayers } from './cards/cardLayers';
import styles from './GameCard.module.css';

const cssColour = ([r, g, b, a]: readonly [number, number, number, number]) => `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)} / ${a})`;
const frame = (faces: CardFaces) => ({ '--w': faces.size[0], '--h': faces.size[1] }) as CSSProperties;

/** The whole card with the parallax and rainbow layers, over the DOM layers that stay under it for layout and readers. */
function Layers({ faces, look, card }: { faces: CardFaces; look: CardStyle; card?: WireCard }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useCardLayers(ref, faces, look, card);
  return <canvas ref={ref} className={styles.layers} aria-hidden="true" />;
}

/** A face-up card in the game's proportion; `label` is its name for screen readers. */
export function GameCardFace({ card, faces, label }: { card: WireCard; faces: CardFaces; label: string }) {
  const rank = String(card.rank);
  const look = card.enh ? faces.enh[card.enh] : undefined;
  return (
    <span className={styles.card} role="img" aria-label={label} data-suit={card.suit} data-enh={look ? card.enh : undefined} style={frame(faces)}>
      <img className={styles.layer} src={look?.face ?? faces.face} alt="" draggable={false} />
      {look && <span className={styles.tint} style={{ '--tint': cssColour(look.tint) } as CSSProperties} />}
      <img className={styles.layer} src={faces.suit[card.suit][rank]} alt="" draggable={false} />
      <span className={styles.rank} style={{ '--glyph': `url("${faces.rank[rank]}")`, '--ink': cssColour(faces.rankColor[card.suit]) } as CSSProperties} />
      {(look?.rainbow || look?.parallax) && <Layers faces={faces} look={look} card={card} />}
    </span>
  );
}

export function JokerFace({ big, faces, label }: { big: boolean; faces: CardFaces; label: string }) {
  return (
    <span className={styles.card} role="img" aria-label={label} style={frame(faces)}>
      <img className={styles.layer} src={faces.face} alt="" draggable={false} />
      <img className={styles.layer} src={faces.joker[big ? 'big' : 'little']} alt="" draggable={false} />
      <span className={styles.rank} style={{ '--glyph': `url("${faces.joker.rank}")`, '--ink': cssColour(faces.rankColor[big ? 'hearts' : 'spades']) } as CSSProperties} />
    </span>
  );
}

/** The back of a card in the game's proportion; an enhanced card's back when the package has its look. */
export function GameCardBack({ faces, enh }: { faces: CardFaces; enh?: CardEnh | null }) {
  const look = enh ? faces.enh[enh] : undefined;
  return (
    <span className={styles.card} aria-hidden="true" data-enh={look ? enh : undefined} style={frame(faces)}>
      <img className={styles.layer} src={look?.back ?? faces.back} alt="" draggable={false} />
      {(look?.rainbow || look?.parallax) && <Layers faces={faces} look={look} />}
    </span>
  );
}
