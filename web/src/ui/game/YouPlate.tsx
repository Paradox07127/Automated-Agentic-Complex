import type { ReactNode } from 'react';
import styles from './YouPlate.module.css';

/** 用户名牌（百科 .w-you） */
export interface YouPlateProps {
  micro: string;
  /** 称呼；没有时给 null，显示 `empty` */
  name: string | null;
  note?: ReactNode;
  empty: string;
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
          {note != null && <span title={typeof note === 'string' ? note : undefined}>{note}</span>}
        </span>
      </button>
    </span>
  );
}
