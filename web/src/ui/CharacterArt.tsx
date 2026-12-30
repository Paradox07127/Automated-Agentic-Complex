import { useState, type CSSProperties } from 'react';
import { Icon } from './Icon';
import styles from './CharacterArt.module.css';

export interface CharacterArtProps {
  /** `CharacterEntry.head` / `.portrait` */
  src?: string | undefined;
  name?: string | undefined;
  kind: 'head' | 'portrait';
  w: number;
  h: number;
  /** Without it, right-angled on a framed ground; bare: no frame and no ground. */
  shape?: 'round' | 'square' | 'bare';
  /** The character whose game portrait frame goes round it. */
  framed?: string | undefined;
}

/** The characters with a frame of their own in game-ui/frame; the others share the plain one. */
const OWN_FRAME = new Set(['akekuri', 'arclight', 'avywenna', 'chen', 'ember', 'jsspsi', 'laevatain', 'lastrite', 'pelica', 'snowshine', 'zhuangfangyi']);

/** The first letter or digit of a name, past its opening quotes and marks. */
const initial = (name: string) => /[\p{L}\p{N}]/u.exec(name)?.[0].toUpperCase();

export function CharacterArt({ src, name, kind, w, h, shape, framed }: CharacterArtProps) {
  const [failed, setFailed] = useState<string>();
  const url = src !== failed ? src : undefined;
  const letter = (name && initial(name)) || undefined;
  const size = { '--art-w': `${w}px`, '--art-h': `${h}px`, '--art-min': `${Math.min(w, h)}px` } as CSSProperties;
  return (
    <span className={styles.frame} data-stub="CharacterArt" data-kind={kind} data-shape={shape} data-framed={framed === undefined ? undefined : ''} data-empty={url ? undefined : ''} style={size}>
      {url ? <img className={styles.art} data-kind={kind} src={url} width={w} height={h} alt="" onError={() => setFailed(url)} /> : <i className={styles.empty} data-initial={letter} aria-hidden="true">{!letter && <Icon name="character" size={Math.min(w, h) / 2} />}</i>}
      {framed !== undefined && (
        <i className={styles.border} style={{ backgroundImage: `url('/game-ui/frame/${OWN_FRAME.has(framed) ? framed : 'default'}.webp')` }} aria-hidden="true" />
      )}
    </span>
  );
}
