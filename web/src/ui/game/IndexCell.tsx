import { useRef, useState, type ReactNode } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { delayClip, useGameClip } from '../fx/useGameClip';
import styles from './IndexCell.module.css';

/** 百科列表行（游戏百科 TabCell）：46 高的浅灰板，右端一列斜纹；可选的左图标、名称、右端深色块里的计数；按下时换成百科的选中板、浅色字、左侧黄竖条。撑满所在的网格列。 */
export interface IndexCellProps {
  /** 左端图标 */
  icon?: ReactNode;
  /** 名称 */
  label: string;
  /** 右端计数；不给不画 */
  count?: number | string;
  /** 当前选中的分类 */
  pressed?: boolean;
  /** 在列里的序号：进场（wikiCellIn）每格晚 40 ms */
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
