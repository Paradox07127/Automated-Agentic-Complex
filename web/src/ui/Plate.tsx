import type { ReactNode } from 'react';
import styles from './Plate.module.css';

export interface PlateProps {
  no: string;
  label: string;
  children: ReactNode;
}

export function Plate({ no, label, children }: PlateProps) {
  return (
    <section className={styles.plate} data-stub="Plate" aria-label={label}>
      <span className={styles.no} aria-hidden="true">
        {no}
      </span>
      {children}
    </section>
  );
}
