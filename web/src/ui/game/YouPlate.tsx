import type { ReactNode } from 'react';
import styles from './YouPlate.module.css';

/** 用户名牌（百科 .w-you）：62 高的深色板，上面一行微型英文，下面大号称呼和一句说明，右上一枚虚线圆；按下时左侧黄竖条。撑满所在的列。 */
export interface YouPlateProps {
  /** 微型英文，如 YOU / PROFILE */
  micro: string;
  /** 称呼；没有时给 null，显示 `empty` */
  name: string | null;
  /** 称呼右边的一句说明 */
  note?: ReactNode;
  /** 没有称呼时的那行字 */
  empty: string;
  /** 读屏名称 */
  label: string;
  pressed: boolean;
  onClick: () => void;
}

export function YouPlate({ micro, name, note, empty, label, pressed, onClick }: YouPlateProps) {
  return (
    <span className={styles.plate} data-stub="YouPlate" data-none={name == null || undefined}>
      <button type="button" aria-pressed={pressed} aria-label={label} onClick={onClick}>
        <small aria-hidden="true">{micro}</small>
        <span className={styles.who}>
          <b title={name ?? undefined}>{name ?? empty}</b>
          {note != null && <span>{note}</span>}
        </span>
      </button>
    </span>
  );
}
