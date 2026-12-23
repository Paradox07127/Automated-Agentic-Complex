import { useRef, useState, type ReactNode } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { delayClip, useGameClip } from '../fx/useGameClip';
import styles from './IndexCell.module.css';

/** 百科列表行（游戏百科 TabCell） */
export interface IndexCellProps {
  icon?: ReactNode;
  label: string;
  /** 右端计数；不给不画 */
  count?: number | string;
  pressed?: boolean;
  i?: number;
  onClick?: () => void;
}

export function IndexCell({ icon, label, count, pressed = false, i, onClick }: IndexCellProps) {
  const ref = useRef<HTMLButtonElement>(null);
  // The delay is the place at mount: a cell that moves later in the column must not play its entry again.
  const [clip] = useState(() => delayClip(gameClips.wikiCellIn, (i ?? 0) * 40));
  useGameClip(clip, ref, { autoplay: true });
  return (
    <button
      ref={ref}
      type="button"
      className={styles.cell}
      data-g="cell"
      data-stub="IndexCell"
      aria-pressed={pressed}
      data-theme={pressed ? 'dark' : undefined}
      onClick={onClick}
    >
      <i className={styles.yb} aria-hidden="true" />
      {icon != null && <span className={styles.ic}>{icon}</span>}
      <span className={styles.ct}>{label}</span>
      {count != null && (
        <span className={`${styles.n} num`} data-count="">
          {count}
        </span>
      )}
    </button>
  );
}
