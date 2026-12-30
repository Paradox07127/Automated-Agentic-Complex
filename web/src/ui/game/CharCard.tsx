import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CharacterArt } from '../CharacterArt';
import { Icon } from '../Icon';
import { Slab } from './Slab';
import { placeAt, type Box } from './WatchKey';
import styles from './CharCard.module.css';

/** 角色卡 */
export interface CharCardProps {
  box: Box;
  name: string;
  id?: string | undefined;
  head?: string | null;
  /** The card's framed ground, dark under the head and the words. */
  cover?: string | undefined;
  doing?: string;
  meta?: ReactNode;
  compact?: boolean;
  onClick: () => void;
}

/** What the pages put between the parts of `doing` (the app, then what she does). */
const DOING_SEP = ' │ ';

export function CharCard({ box, name, id: of, head, cover, doing, meta, compact, onClick }: CharCardProps) {
  const rect = [[0, 0], [box.width, 0], [box.width, box.height], [0, box.height]] as const;
  const size = compact ? 44 : 56;
  const { t } = useTranslation('game');
  const id = useId();
  // The label replaces the card's text, so what she is doing and the outfit line come back as its description.
  const described = [doing && `${id}-doing`, meta != null && `${id}-meta`].filter(Boolean).join(' ') || undefined;
  return (
    <button type="button" className={styles.char} {...placeAt(box)} aria-label={t('charCard.label', { name })} aria-describedby={described} onClick={onClick} data-g="home" data-compact={compact || undefined} data-cover={cover ? '' : undefined} data-stub="CharCard">
      <Slab pts={rect} w={box.width} h={box.height} depth={8} tone="dark">
        <span className={styles.charIn} data-cover={cover ? '' : undefined}>
          {cover && <img className={styles.charCover} src={cover} alt="" draggable={false} />}
          <span className={styles.charHead} data-framed={of === undefined ? undefined : ''} aria-hidden="true">
            <CharacterArt src={head ?? undefined} name={name} kind="head" shape="bare" w={size} h={size} framed={of} />
          </span>
          <span className={styles.charText}>
            <b className={styles.charName} title={name}>{name}</b>
            {compact && <span className={styles.charEn}>Operator</span>}
            {doing && (
              <span id={`${id}-doing`} className={styles.charDoing} title={doing}>
                {doing.split(DOING_SEP).map((part, i) =>
                  i === 0 ? (
                    <span key={i} className={styles.charDoingPart}>{part}</span>
                  ) : (
                    <span key={i} className={styles.charDoingMore}>
                      <span className={styles.charDoingSep}>{DOING_SEP.trim()}</span>
                      <span className={styles.charDoingPart}>{part}</span>
                    </span>
                  ),
                )}
              </span>
            )}
            {meta != null && (
              <span id={`${id}-meta`} className={styles.charMetaSlot}>
                {meta}
              </span>
            )}
          </span>
          <span className={styles.charGo} aria-hidden="true">
            <Icon name="chev" size={14} />
          </span>
        </span>
      </Slab>
    </button>
  );
}

/** 角色卡最后一行 */
export function CharMeta({ outfit, fps }: { outfit: string | null; fps?: string }) {
  if (!outfit && fps == null) return null;
  return (
    <span className={styles.charMeta}>
      {outfit && <span className={styles.charOutfit}>{outfit}</span>}
      {fps != null && (
        <span className={styles.charFps}>
          <b>{fps}</b> FPS
        </span>
      )}
    </span>
  );
}
