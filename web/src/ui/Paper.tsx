import type { ReactNode } from 'react';
import styles from './Paper.module.css';

/** 白纸卡（面板第 3 级）：只给决策（审批、复核、待确认）；两种主题下都是白纸，里面按亮色令牌取色。 */
export interface PaperProps {
  /** 优先级：只有 1 attention */
  priority?: 1;
  /** 内容 */
  children?: ReactNode;
}

export function Paper({ children }: PaperProps) {
  return (
    <section data-theme="light" className={styles.paper} data-stub="Paper">
      {children}
    </section>
  );
}
