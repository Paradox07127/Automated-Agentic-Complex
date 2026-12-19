import type { ReactNode } from 'react';
import { PanelHead } from './PanelHead';
import styles from './StatPanel.module.css';

/** 统计面板（简报 .y-p）：两种主题下都是深灰板，左上一角白折角，右下一枚斜纹小标；头是黄竖条标题（PanelHead line），标题后一串点，右边插槽放图例、说明或分段开关。 */
export interface StatPanelProps {
  /** 标题 */
  title: string;
  /** 右侧插槽 */
  right?: ReactNode;
  /** 落点名（data-nav-target） */
  nav?: string;
  className?: string;
  children: ReactNode;
}

export function StatPanel({ title, right, nav, className, children }: StatPanelProps) {
  return (
    <section className={className ? `${styles.panel} ${className}` : styles.panel} aria-label={title} data-theme="dark" data-stub="StatPanel" data-depth="" data-nav-target={nav}>
      <div className={styles.head}>
        <PanelHead look="line" title={title} right={right} />
      </div>
      {children}
    </section>
  );
}
