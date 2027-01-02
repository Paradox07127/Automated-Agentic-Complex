import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavTarget } from '../../../shell/nav';
import { CommWave } from '../../../ui/game';
import { hasSpeech, Speech } from '../bubble/Speech';
import { TimerLine } from '../bubble/TimerLine';
import type { CollapseTimer } from '../bubble/useCollapse';
import { isLive, type Bar } from './commReducer';
import styles from './Subtitle.module.css';

interface SubtitleProps {
  bar: Bar;
  /** A side session's answer, under her line. */
  side: Bar | null;
  /** Her line before this one, while the talk still keeps it. */
  prev: string | null;
  name: string;
  /** 展开全文: the line whole in the talk window. */
  onOpen: () => void;
  go: (to: NavTarget) => void;
  /** 重试 of a failed line of hers; undefined hides it. */
  retryOf: (bar: Bar) => (() => void) | undefined;
  /** 回复 · 停止 · the votes · ✕, on hover under the band. */
  acts: ReactNode;
  stickerOf: (name: string | null | undefined) => string | undefined;
  timer: CollapseTimer | null;
  speaking: boolean;
  hovered: boolean;
}

/**
 * 字幕: while she is hidden or full screen covers her, the game's dialogue subtitle (dialogsubtitlepanel) under the menu
 * bar, with no card: white words over a feathered dark shade that fades out on every side, a thin rule with a dot at each
 * end down their left, her name small and yellow over her line, and her line before it in grey above. Dark in both themes,
 * so it reads on a light or a dark desktop. The hover row and the lap of its time round the edge are the bubble's. It stays
 * where native puts it.
 */
export function Subtitle({ bar, side, prev, name, onOpen, go, retryOf, acts, stickerOf, timer, speaking, hovered }: SubtitleProps) {
  const { t } = useTranslation('chat');
  const [focused, setFocused] = useState(false);
  const open = hovered || focused;
  return (
    <div
      className={styles.sub}
      data-subtitle-band=""
      data-region=""
      data-theme="dark"
      data-open={open ? '' : undefined}
      onFocus={() => setFocused(true)}
      onBlur={(e) => setFocused(e.currentTarget.contains(e.relatedTarget))}
    >
      {prev && <p className={styles.prev}>{prev}</p>}
      <div className={styles.band}>
        {(name || speaking) && (
          <div className={styles.head}>
            {name && <p className={styles.name}>{name}</p>}
            {speaking && <CommWave playing />}
          </div>
        )}
        {[bar, side].map(
          (b) => {
            if (!b) return null;
            const sticker = !isLive(b) ? stickerOf(b.sticker) : undefined;
            return (
              <div key={b.id} data-subtitle="">
                {hasSpeech(b) && <Speech bar={b} onOpen={onOpen} go={go} retry={retryOf(b)} />}
                {sticker && <img className={styles.sticker} data-sticker="" src={sticker} alt={t('message.sticker', { name })} draggable={false} />}
              </div>
            );
          },
        )}
        {!speaking && timer && <TimerLine timer={timer} radius={10} />}
      </div>
      {acts && <div className={styles.acts} data-region={open ? '' : undefined}>{acts}</div>}
    </div>
  );
}
