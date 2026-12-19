import { useState, type CSSProperties, type ReactNode } from 'react';
import type { NavTarget } from '../../../shell/nav';
import { Speech } from '../bubble/Speech';
import type { CollapseTimer } from '../bubble/useCollapse';
import type { Bar } from './commReducer';
import styles from './Subtitle.module.css';

export interface SubtitleProps {
  bar: Bar;
  /** A side session's answer, under her line. */
  side: Bar | null;
  /** Her line before this one, while the talk still keeps it. */
  prev: string | null;
  name: string;
  /** 展开全文: the line whole in the 通讯窗. */
  onOpen: (bar: Bar) => void;
  go: (to: NavTarget) => void;
  /** 回复 · 停止 · the votes, on hover under the band. */
  acts: ReactNode;
  /** ✕, on the band's right end, on hover. */
  close: ReactNode;
  timer: CollapseTimer | null;
  speaking: boolean;
  hovered: boolean;
}

/**
 * 字幕: while she is hidden or full screen covers her, the game's dialogue subtitle (dialogsubtitlepanel) under the menu
 * bar, with no card: white words over a feathered dark shade that fades out on every side, a thin rule with a dot at each
 * end down their left, her name small and yellow over her line, and her line before it in grey above. Dark in both themes,
 * so it reads on a light or a dark desktop. The hover row, ✕ and the time line under the words are the bubble's. It stays
 * where native puts it.
 */
export function Subtitle({ bar, side, prev, name, onOpen, go, acts, close, timer, speaking, hovered }: SubtitleProps) {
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
        {name && <p className={styles.name}>{name}</p>}
        {[bar, side].map(
          (b) =>
            b && (
              <div key={b.id} data-subtitle="">
                <Speech bar={b} name="" onOpen={() => onOpen(b)} go={go} />
              </div>
            ),
        )}
        {speaking ? (
          <span className={styles.wave} data-voice-wave="" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
        ) : (
          timer && (
            <span
              key={timer.key}
              className={styles.timer}
              data-bubble-timer=""
              data-paused={timer.paused ? '' : undefined}
              aria-hidden="true"
              style={{ '--timer-ms': `${timer.ms}ms`, '--timer-from': String(timer.total > 0 ? timer.ms / timer.total : 1) } as CSSProperties}
            />
          )
        )}
      </div>
      {close && <div className={styles.close}>{close}</div>}
      {acts && <div className={styles.acts} data-region={open ? '' : undefined}>{acts}</div>}
    </div>
  );
}
