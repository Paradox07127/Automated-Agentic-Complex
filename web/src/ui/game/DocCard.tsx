import type { ReactNode } from 'react';
import { Icon } from '../Icon';
import { KitGlyph } from './KitGlyph';
import { PanelHead } from './PanelHead';
import styles from './DocCard.module.css';

/** 档案卡（角色 › 设定 .cr-doc） */
export interface DocCardProps {
  title: string;
  children?: ReactNode;
}

export function DocCard({ title, children }: DocCardProps) {
  return (
    <section className={styles.card} data-stub="DocCard" aria-label={title}>
      <PanelHead title={title} icon={<KitGlyph name="icon_profile_record_2" size={16} plain={<Icon name="folder" />} />} />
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
