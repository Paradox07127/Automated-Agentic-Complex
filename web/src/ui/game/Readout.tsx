import type { ReactNode } from 'react';
import styles from './Readout.module.css';

/** 读数刻 */
export interface ReadTickProps {
  /** 数；没有时写「—」 */
  value: ReactNode;
  unit?: string;
  label: ReactNode;
  tone?: 'main' | 'ink' | 'warn' | 'bad';
  /** 默认 md（17 px），lg 24 px */
  size?: 'md' | 'lg';
  inline?: boolean;
}

export function ReadTick({ value, unit, label, tone = 'main', size = 'md', inline }: ReadTickProps) {
  return (
    <span className={styles.tick} data-stub="ReadTick" data-tone={tone} data-size={size} data-inline={inline || undefined}>
      <b className={styles.value}>
        {value}
        {unit && <small>{unit}</small>}
      </b>
      <span className={styles.label}>{label}</span>
    </span>
  );
}
