import type { ReactNode } from 'react';
import styles from './GameFrame.module.css';

/** 游戏外框 */
export interface GameFrameProps {
  variant?: 'media';
  label?: string;
  children?: ReactNode;
}

export function GameFrame({ variant, label, children }: GameFrameProps) {
  return (
    <div className={styles.frame} data-stub="GameFrame" data-variant={variant} role={label ? 'region' : undefined} aria-label={label}>
      {variant === 'media' && (
        <>
          <i className={styles.tickL} aria-hidden="true" />
          <i className={styles.tickR} aria-hidden="true" />
        </>
      )}
      {children}
    </div>
  );
}
