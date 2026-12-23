import type { ReactNode } from 'react';
import styles from './Paper.module.css';

export interface PaperProps {
  children: ReactNode;
}

export function Paper({ children }: PaperProps) {
  return (
    <section data-theme="light" className={styles.paper} data-stub="Paper">
      {children}
    </section>
  );
}
