import type { ReactNode } from 'react';
import styles from './FootBar.module.css';

/** 页面底部操作条：深色条，左边一行提示（键位提示、SRowFoot），右边一组按钮；两种主题下都是深色。desk 款是舞台下的桌面播放条（.cr-desk）；veil 款是整屏底栏（首次设置 .o-foot：黑 50% 底加白色顶线）；paper 款是纸面面板的脚注（命令面板 .ft：无底、灰色顶线、灰字）。 */
export interface FootBarProps {
  /** page 页脚（默认，40 高）；desk 舞台下的播放条：46 高、更深的底，左边一组控件不省略，按钮靠右；veil 74 高、黑 50% 底、白 20% 顶线；paper 无底、#bbb 顶线、12 号灰字 */
  look?: 'page' | 'desk' | 'veil' | 'paper';
  /** 读屏名称 */
  label: string;
  /** 左侧提示，占满剩下的宽，过长省略 */
  hint?: ReactNode;
  /** 右侧按钮组 */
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
