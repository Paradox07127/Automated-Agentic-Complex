import type { ReactNode } from 'react';
import styles from './PanelHead.module.css';

/** 面板头 */
export interface PanelHeadProps {
  title: string;
  right?: ReactNode;
}

export function PanelHead({ title, right }: PanelHeadProps) {
  return (
    <div className={styles.head} data-stub="PanelHead">
      <h3 className={styles.title} title={title}>
        {title}
      </h3>
      {right != null && (
        <div className={styles.right} data-theme="dark">
          {right}
        </div>
      )}
    </div>
  );
}
