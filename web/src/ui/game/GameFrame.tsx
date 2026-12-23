import type { ReactNode } from 'react';
import { Barcode, MicroLabel } from './Marks';
import styles from './GameFrame.module.css';

/** 游戏外框 */
export interface GameFrameProps {
  title?: ReactNode;
  micro?: string;
  foot?: string;
  variant?: 'monitor' | 'media' | 'chart';
  label?: string;
  /** 紧凑内边距：只对 chart，给内容留一圈窄边 */
  compact?: boolean;
  children?: ReactNode;
}

export function GameFrame({ title, micro, foot, variant = 'monitor', label, compact, children }: GameFrameProps) {
  const own = { className: styles.frame, 'data-stub': 'GameFrame', 'data-variant': variant, 'data-compact': compact || undefined, role: label ? 'region' : undefined, 'aria-label': label };
  if (variant === 'chart')
    return (
      <div {...own}>
        <div className={styles.head}>
          {title}
          {micro && <MicroLabel>{micro}</MicroLabel>}
        </div>
        <div className={styles.body}>{children}</div>
      </div>
    );
  if (variant === 'media')
    return (
      <div {...own}>
        <i className={styles.cross} data-at="a" aria-hidden="true" />
        <i className={styles.cross} data-at="b" aria-hidden="true" />
        <i className={styles.tickL} aria-hidden="true" />
        <i className={styles.tickR} aria-hidden="true" />
        {micro && (
          <span className={styles.mediaMark} aria-hidden="true">
            <MicroLabel>{micro}</MicroLabel>
          </span>
        )}
        <span className={styles.mediaCode}>
          <Barcode width={40} height={8} />
        </span>
        {children}
      </div>
    );
  return (
    <div {...own}>
      {title != null && (
        <span className={styles.tagTitle}>
          {title}
          {micro && <MicroLabel>{micro}</MicroLabel>}
        </span>
      )}
      {children}
      {foot && (
        <span className={styles.foot} aria-hidden="true">
          <Barcode width={60} height={8} />
          <MicroLabel>{foot}</MicroLabel>
        </span>
      )}
    </div>
  );
}
