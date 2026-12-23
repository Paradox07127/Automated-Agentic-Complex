import type { ReactNode } from 'react';
import styles from './PanelHead.module.css';

/** 面板头 */
export interface PanelHeadProps {
  title: string;
  icon?: ReactNode;
  right?: ReactNode;
  look?: 'doc' | 'bar' | 'line';
}

export function PanelHead({ title, icon, right, look = 'doc' }: PanelHeadProps) {
  return (
    <div className={styles.head} data-stub="PanelHead" data-look={look} data-depth={look === 'bar' ? '' : undefined}>
      {icon != null && (
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
      )}
      <h3 className={styles.title} title={title}>
        {title}
      </h3>
      {right != null && (
        <div className={styles.right} data-theme={look === 'line' ? undefined : 'dark'}>
          {right}
        </div>
      )}
    </div>
  );
}
