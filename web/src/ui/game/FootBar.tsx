import type { ReactNode } from 'react';
import styles from './FootBar.module.css';

/** 页面底部操作条：深色条，左边一行提示（键位提示、SRowFoot），右边一组按钮；两种主题下都是深色。 */
export interface FootBarProps {
  /** 读屏名称 */
  label: string;
  /** 左侧提示，占满剩下的宽，过长省略 */
  hint?: ReactNode;
  /** 右侧按钮组 */
  actions?: ReactNode;
}

export function FootBar({ label, hint, actions }: FootBarProps) {
  return (
    <div role="group" aria-label={label} className={styles.bar} data-stub="FootBar">
      <div className={styles.hint}>{hint}</div>
      {actions != null && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
