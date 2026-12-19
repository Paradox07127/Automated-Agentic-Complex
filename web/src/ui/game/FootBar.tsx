import type { ReactNode } from 'react';
import styles from './FootBar.module.css';

/** 页面底部操作条：深色条，左边一行提示（键位提示、SRowFoot），右边一组按钮；两种主题下都是深色。desk 款是舞台下的桌面播放条（.cr-desk）。 */
export interface FootBarProps {
  /** page 页脚（默认，40 高）；desk 舞台下的播放条：46 高、更深的底，左边一组控件不省略，按钮靠右 */
  look?: 'page' | 'desk';
  /** 读屏名称 */
  label: string;
  /** 左侧提示，占满剩下的宽，过长省略 */
  hint?: ReactNode;
  /** 右侧按钮组 */
  actions?: ReactNode;
}

export function FootBar({ look = 'page', label, hint, actions }: FootBarProps) {
  return (
    <div role="group" aria-label={label} className={styles.bar} data-stub="FootBar" data-look={look}>
      <div className={styles.hint}>{hint}</div>
      {actions != null && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
