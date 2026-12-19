import type { ReactNode } from 'react';
import styles from './ValueChip.module.css';

/** 值胶囊：白色双段胶囊，左段是值、细线后右段是说明，整颗是一个按钮（打开它的编辑）；文字太长时值先截短。 */
export interface ValueChipProps {
  /** 左段：值（一句口头禅、一段正文的开头） */
  value: ReactNode;
  /** 右段：说明（什么时候说、哪一项） */
  note?: ReactNode;
  /** 它的编辑开着：换黄色胶囊，aria-expanded */
  expanded?: boolean;
  /** 悬停提示 */
  title?: string;
  /** 点击 */
  onClick?: () => void;
}

export function ValueChip({ value, note, expanded, title, onClick }: ValueChipProps) {
  return (
    <button type="button" className={styles.chip} data-stub="ValueChip" data-depth="" aria-expanded={expanded} title={title} onClick={onClick}>
      <b className={styles.value}>{value}</b>
      {note != null && <small className={styles.note}>{note}</small>}
    </button>
  );
}
