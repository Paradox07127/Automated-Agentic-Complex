import type { ReactNode } from 'react';
import { Icon } from '../Icon';
import { PanelHead } from './PanelHead';
import styles from './DocCard.module.css';

/** 档案卡（角色 › 设定 .cr-doc） */
export interface DocCardProps {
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

/** 档案卡下半的一列（口头禅 .cr-phr） */
export interface DocListProps {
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
