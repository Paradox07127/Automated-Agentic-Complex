import type { ReactNode } from 'react';
import styles from './FootBar.module.css';

/** 页面底部操作条 */
export interface FootBarProps {
  look?: 'page' | 'desk' | 'paper';
  label: string;
  hint?: ReactNode;
  actions?: ReactNode;
}

export function FootBar({ look = 'page', label, hint, actions }: FootBarProps) {
  return (
    <div role="group" aria-label={label} className={styles.bar} data-stub="FootBar" data-look={look} data-theme={look === 'paper' ? undefined : 'dark'}>
      <div className={styles.hint}>{hint}</div>
      {actions != null && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
