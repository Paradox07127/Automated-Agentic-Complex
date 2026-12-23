import type { ReactNode } from 'react';
import styles from './PanelSec.module.css';

/** 角色面板里的分组标题（样机 .cr-hd） */
export interface PanelSecProps {
  title: string;
  count?: string;
  children?: ReactNode;
}

export function PanelSec({ title, count, children }: PanelSecProps) {
  return (
    <div className={styles.row} data-stub="PanelSec">
      <div className={styles.sec}>
        <h3 title={title}>{title}</h3>
        {count != null && <small className="num">{count}</small>}
      </div>
      {children}
    </div>
  );
}
