import type { ReactNode } from 'react';
import styles from './NumBlock.module.css';

/** 数字块 */
export interface NumBlockProps {
  label: string;
  /** 大数字；没有时写「—」 */
  value: ReactNode;
  note?: ReactNode;
  warn?: boolean;
}

export function NumBlock({ label, value, note, warn }: NumBlockProps) {
  return (
    <div className={styles.block} data-stub="NumBlock" data-warn={warn || undefined} data-depth="">
      <span className={styles.label}>{label}</span>
      <b className={`${styles.value} num`}>{value}</b>
      {note != null && (
        <span className={styles.note} title={typeof note === 'string' ? note : undefined}>
          {note}
        </span>
      )}
    </div>
  );
}
