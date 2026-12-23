import type { ReactNode } from 'react';
import { MicroLabel } from './Marks';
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

/** 读数板的一格 */
export interface ReadoutCell {
  label: ReactNode;
  meter?: ReactNode;
  value?: ReactNode;
  word?: ReactNode;
  end?: boolean;
}

/** 读数板 */
export interface ReadoutPlateProps {
  cells: readonly ReadoutCell[];
  eyebrow?: string;
  label?: string;
  compact?: boolean;
}

export function ReadoutPlate({ cells, eyebrow, label, compact }: ReadoutPlateProps) {
  return (
    <section className={styles.plate} data-stub="ReadoutPlate" data-compact={compact || undefined} aria-label={label}>
      <i className={styles.cross} data-at="a" aria-hidden="true" />
      <i className={styles.cross} data-at="b" aria-hidden="true" />
      {eyebrow && (
        <span className={styles.eyebrow}>
          <MicroLabel>{eyebrow}</MicroLabel>
        </span>
      )}
      {cells.map((c, i) => (
        <div key={i} className={styles.cell} data-end={c.end || undefined}>
          <span className={styles.k}>{c.label}</span>
          {c.meter}
          {c.value != null && <b className={styles.v}>{c.value}</b>}
          {c.word != null && <span className={styles.w}>{c.word}</span>}
        </div>
      ))}
    </section>
  );
}
