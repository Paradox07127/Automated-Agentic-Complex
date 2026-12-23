import type { ReactNode } from 'react';
import { Icon } from './Icon';
import styles from './Banner.module.css';

export interface BannerProps {
  severity: 'warning' | 'info';
  title: string;
  desc?: ReactNode;
  actions?: ReactNode;
}

export function Banner({ severity, title, desc, actions }: BannerProps) {
  return (
    <div role="status" className={styles.banner} data-stub="Banner" data-severity={severity}>
      <span className={styles.icon}>
        <Icon name={severity === 'warning' ? 'warn' : 'moonz'} size={16} />
      </span>
      <strong className={styles.title}>{title}</strong>
      {desc && <span className={styles.desc}>{desc}</span>}
      {actions && <span className={styles.actions}>{actions}</span>}
    </div>
  );
}
