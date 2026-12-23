import { useState, type CSSProperties } from 'react';
import styles from './CharacterArt.module.css';

export interface CharacterArtProps {
  /** `CharacterEntry.head` / `.portrait` */
  src?: string | undefined;
  name?: string | undefined;
  kind: 'head' | 'portrait';
  w: number;
  h: number;
  /** Without it, the cut corners with the hatch behind; bare: no frame, right-angled corners. */
  shape?: 'round' | 'square' | 'bare';
}

/** The first letter or digit of a name, past its opening quotes and marks. */
const initial = (name: string) => /[\p{L}\p{N}]/u.exec(name)?.[0].toUpperCase();

export function CharacterArt({ src, name, kind, w, h, shape }: CharacterArtProps) {
  const [failed, setFailed] = useState<string>();
  const url = src !== failed ? src : undefined;
  const size = { '--art-w': `${w}px`, '--art-h': `${h}px`, '--art-min': `${Math.min(w, h)}px` } as CSSProperties;
  return (
    <span className={styles.frame} data-stub="CharacterArt" data-kind={kind} data-shape={shape} data-empty={url ? undefined : ''} style={size}>
      {url ? <img className={styles.art} data-kind={kind} src={url} width={w} height={h} alt="" onError={() => setFailed(url)} /> : <i className={styles.empty} data-initial={(name && initial(name)) || undefined} aria-hidden="true" />}
    </span>
  );
}
