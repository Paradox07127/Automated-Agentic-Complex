import type { ReactNode } from 'react';
import styles from './PanelHead.module.css';

/** 面板头。doc（默认，角色档案卡的头 .cr-doc .dh）：32 高深色条，图标 + 标题，右端条码纹；bar（.cr-bar）：22 高深灰细条，右端放「···」；
 *  line（简报面板 .y-hd）：没有底，黄竖条 + 14 字标题。标题后可带一个计数块，右边插槽放操作或读数。 */
export interface PanelHeadProps {
  /** 标题 */
  title: string;
  /** 标题前的图标（doc） */
  icon?: ReactNode;
  /** 标题后的计数块 */
  count?: number | string;
  /** 右侧插槽 */
  right?: ReactNode;
  /** 样子，默认 doc */
  look?: 'doc' | 'bar' | 'line';
}

export function PanelHead({ title, icon, count, right, look = 'doc' }: PanelHeadProps) {
  return (
    <div className={styles.head} data-stub="PanelHead" data-look={look} data-depth={look === 'bar' ? '' : undefined}>
      {icon != null && (
        <span className={styles.icon} aria-hidden="true">
          {icon}
        </span>
      )}
      <h3 className={styles.title} title={title}>
        {title}
      </h3>
      {count != null && <span className={`${styles.count} num`}>{count}</span>}
      {right != null && <div className={styles.right}>{right}</div>}
    </div>
  );
}
