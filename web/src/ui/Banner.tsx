import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import styles from './Banner.module.css';

export interface BannerProps {
  severity: 'warning' | 'info';
  /** Default: the severity's own. */
  icon?: IconName;
  title: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
}

export function Banner({ severity, icon = severity === 'warning' ? 'warn' : 'moonz', title, desc, actions }: BannerProps) {
  return (
    <div role="status" className={styles.banner} data-stub="Banner" data-severity={severity}>
      <span className={styles.icon}>
        <Icon name={icon} size={16} />
      </span>
      <strong className={styles.title}>{title}</strong>
      {desc && <span className={styles.desc}>{desc}</span>}
      {actions && <span className={styles.actions}>{actions}</span>}
    </div>
  );
}
