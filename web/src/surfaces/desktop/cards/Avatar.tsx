// A player's head in the game's framed player head: its shadow, the dark square, the head and the Endfield frame over them. A seat
// without a head (the user has no game account) shows the game's empty state in the same frame.
import { useState } from 'react';
import { hud } from './gameUi';
import styles from './Avatar.module.css';

/** `className` sets the frame's size through `--av`. */
export function Avatar({ src, className }: { src?: string | undefined; className?: string | undefined }) {
  const [failed, setFailed] = useState<string>();
  // Without the game's art installed its figure and frame do not load; the dark square and the two lines stay.
  const [noArt, setNoArt] = useState(false);
  const url = src !== failed ? src : undefined;
  return (
    <span className={className ? `${styles.avatar} ${className}` : styles.avatar} data-avatar={url ? 'head' : 'empty'} aria-hidden="true">
      <span className={styles.shadow} />
      <span className={styles.base} />
      {url ? (
        <img className={styles.head} src={url} alt="" draggable={false} onError={() => setFailed(url)} />
      ) : (
        <span className={styles.empty}>
          {!noArt && <img src={hud('icon_friend_cell_char_block')} alt="" draggable={false} onError={() => setNoArt(true)} />}
          <i />
          <i />
        </span>
      )}
      {!noArt && <img className={styles.frame} src={hud('icon_user_avatar_frame_endfield_1')} alt="" draggable={false} onError={() => setNoArt(true)} />}
    </span>
  );
}
