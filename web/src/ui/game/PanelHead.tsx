import type { ReactNode } from 'react';
import styles from './PanelHead.module.css';

/** 深色面板头：一条深色条，左边黄竖条和标题，标题后可带一个计数块，右边插槽放操作或读数。 */
export interface PanelHeadProps {
  /** 标题 */
  title: string;
  /** 标题后的计数块 */
  count?: number | string;
  /** 右侧插槽 */
  right?: ReactNode;
}

export function PanelHead({ title, count, right }: PanelHeadProps) {
  return (
    <div className={styles.head} data-stub="PanelHead">
      <h3 className={styles.title} title={title}>
        {title}
      </h3>
      {count != null && <span className={`${styles.count} num`}>{count}</span>}
      {right != null && <div className={styles.right}>{right}</div>}
    </div>
  );
}
