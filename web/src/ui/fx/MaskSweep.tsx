import type { ReactNode } from 'react';
import styles from './MaskSweep.module.css';

/** Shows its content left to right as a game clip runs --mask-y from 0 (hidden) to 1 on `g`. */
export function MaskSweep({ g, children }: { g: string; children: ReactNode }) {
  return (
    <div className={styles.sweep} data-stub="MaskSweep" data-g={g}>
      {children}
    </div>
  );
}
