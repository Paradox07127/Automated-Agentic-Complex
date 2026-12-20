import type { ReactNode } from 'react';
import styles from './PanelSec.module.css';

/** 角色面板里的分组标题（样机 .cr-hd）：30 高，黄竖条、13 px 粗体墨色标题、旁边一枚 12 px 灰色计数（「4 套」），一条细线到右端的操作键。 */
export interface PanelSecProps {
  /** 标题 */
  title: string;
  /** 标题后的计数，连单位写（「4 套」） */
  count?: string;
  /** 细线右边的操作键（Btn size="sm"） */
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
