import type { ReactNode } from 'react';
import { Icon } from '../Icon';
import { PanelHead } from './PanelHead';
import styles from './DocCard.module.css';

/** 档案卡（角色 › 设定 .cr-doc）：#464644 深色卡、影在正下方；顶上 32 高面板头（文件夹图标 + 标题 + 条码），下面放 DocRow 和 DocList。 */
export interface DocCardProps {
  /** 面板头的标题，也是卡的读屏名 */
  title: string;
  children?: ReactNode;
}

export function DocCard({ title, children }: DocCardProps) {
  return (
    <section className={styles.card} data-stub="DocCard" data-depth="" aria-label={title}>
      <PanelHead
        title={title}
        icon={
          <span className={styles.folder}>
            <Icon name="folder" />
          </span>
        }
      />
      {children}
    </section>
  );
}

/** 档案卡下半的一列（口头禅 .cr-phr）：14.5 浅灰小标题，下面一列 6 间距的胶囊（PhraseRow）。 */
export interface DocListProps {
  /** 小标题 */
  label: string;
  children?: ReactNode;
}

export function DocList({ label, children }: DocListProps) {
  return (
    <div className={styles.list} data-stub="DocList" role="group" aria-label={label}>
      <div className={styles.label} aria-hidden="true">
        {label}
      </div>
      {children}
    </div>
  );
}
