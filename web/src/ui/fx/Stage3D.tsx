import type { CSSProperties, ReactNode } from 'react';
import styles from './Stage3D.module.css';

export interface Stage3DProps {
  /** 视距 px */
  perspective: number;
  /** px */
  w: number;
  /** px */
  h: number;
  children: ReactNode;
}

export function Stage3D({ perspective, w, h, children }: Stage3DProps) {
  return (
    <div className={styles.stage} style={{ '--stage-p': `${perspective}px`, width: w, height: h } as CSSProperties} data-stub="Stage3D">
      <div className={styles.scene}>{children}</div>
    </div>
  );
}
