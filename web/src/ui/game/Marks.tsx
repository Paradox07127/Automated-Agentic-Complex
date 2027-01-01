import type { CSSProperties } from 'react';
import styles from './Marks.module.css';

/** 微型拉丁标注 */
export interface MicroLabelProps {
  children: string;
}

export function MicroLabel({ children }: MicroLabelProps) {
  return (
    <span className={styles.micro} data-stub="MicroLabel" aria-hidden="true">
      {children}
    </span>
  );
}

/** 黄色 NEW 角标：贴在上一层的右上角，位置和大小由那一层的 CSS 给 */
export function NewTag({ spoken }: { spoken?: boolean }) {
  return (
    <i className={styles.newTag} data-new="" aria-hidden={!spoken || undefined}>
      NEW
    </i>
  );
}

/** 菱形标 */
export interface DiamondProps {
  tone?: 'orange' | 'yellow';
  /** 边长 px，默认 9 */
  size?: number;
}

export function Diamond({ tone = 'orange', size = 9 }: DiamondProps) {
  return <i className={styles.diamond} data-stub="Diamond" data-tone={tone} style={{ '--d': `${size}px` } as CSSProperties} aria-hidden="true" />;
}
