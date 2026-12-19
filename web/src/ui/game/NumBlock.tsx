import type { ReactNode } from 'react';
import styles from './NumBlock.module.css';

/** 数字块：深色斜向渐变板，小标签、大数字（可带单位）、一行补充；警示时橙框橙数字；右上角可放一个角标（NEW、红点）。两种主题下都是深色。 */
export interface NumBlockProps {
  /** 小标签 */
  label: string;
  /** 大数字；没有时写「—」 */
  value: ReactNode;
  /** 数字后的小号单位 */
  unit?: string;
  /** 数字下的一行补充，过长省略 */
  note?: ReactNode;
  /** 警示：橙框、橙数字 */
  warn?: boolean;
  /** 右上角角标 */
  badge?: ReactNode;
  /** 给了整块就是按钮 */
  onClick?: () => void;
}

export function NumBlock({ label, value, unit, note, warn, badge, onClick }: NumBlockProps) {
  const inner = (
    <>
      <span className={styles.label}>{label}</span>
      <b className={`${styles.value} num`}>
        {value}
        {unit && <small>{unit}</small>}
      </b>
      {note != null && (
        <span className={styles.note} title={typeof note === 'string' ? note : undefined}>
          {note}
        </span>
      )}
      {badge != null && <span className={styles.badge}>{badge}</span>}
    </>
  );
  const own = { className: styles.block, 'data-stub': 'NumBlock', 'data-warn': warn || undefined, 'data-depth': '' };
  return onClick ? (
    <button type="button" {...own} onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div {...own}>{inner}</div>
  );
}
