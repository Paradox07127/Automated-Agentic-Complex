import type { ReactNode } from 'react';
import type { Severity } from '../domain';
import { Icon, type IconName } from './Icon';
import styles from './Banner.module.css';

/** 全局横幅：浅一级底色加 1 px 墨色框，文字前一个黄色小旗；从不用红。 */
export interface BannerProps {
  /** 语义 */
  severity: Severity;
  /** 标题 */
  title: string;
  /** 说明 */
  desc?: ReactNode;
  /** 计时读数，例如「已断开 00:42」 */
  timer?: string;
  /** 操作按钮 */
  actions?: ReactNode;
}

const ICON: Record<Severity, IconName> = { danger: 'stop', warning: 'warn', info: 'moonz', success: 'ok', neutral: 'privacy' };

export function Banner({ severity, title, desc, timer, actions }: BannerProps) {
  return (
    <div role={severity === 'danger' ? 'alert' : 'status'} className={styles.banner} data-stub="Banner" data-severity={severity}>
      <span className={styles.icon}>
        <Icon name={ICON[severity]} size={16} />
      </span>
      <strong className={styles.title}>{title}</strong>
      {timer && (
        <span className={styles.timer}>
          <Icon name="clock" size={14} />
          {timer}
        </span>
      )}
      {desc && <span className={styles.desc}>{desc}</span>}
      {actions && <span className={styles.actions}>{actions}</span>}
    </div>
  );
}
