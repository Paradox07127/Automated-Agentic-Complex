import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import styles from './Empty.module.css';

export interface EmptyProps {
  title: string;
  desc?: ReactNode;
  icon?: IconName;
  action?: ReactNode;
  size?: 'md' | 'compact';
  /** 列表里的一行：靠左、无框，原因、补充、动作排成一行；只在给了 icon 时画图标 */
  inline?: boolean;
}

export function Empty({ title, desc, icon, action, size = 'md', inline }: EmptyProps) {
  const mark = icon ?? (inline ? undefined : 'grid');
  return (
    <div className={styles.empty} data-stub="Empty" data-icon={mark} data-size={size} data-inline={inline || undefined} role="status">
      <p className={styles.line}>
        {mark && <Icon name={mark} size={16} />}
        <span className={styles.title}>{title}</span>
        {desc && <span className={styles.desc}>{desc}</span>}
      </p>
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
