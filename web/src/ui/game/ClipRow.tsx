import type { DragEvent, ReactNode } from 'react';
import { Icon, type IconName } from '../Icon';
import styles from './ClipRow.module.css';

/** 片段库的一行（.mg-li） */
export interface ClipRowProps {
  kind: 'base' | 'game' | 'own' | 'trig';
  icon: IconName;
  name: string;
  poses?: ReactNode;
  length?: string;
  /** 拖进画布时写入的数据；不给时不能拖 */
  onDragStart?: (e: DragEvent<HTMLButtonElement>) => void;
  onClick: () => void;
  'data-lib-item'?: string;
}

export function ClipRow({ kind, icon, name, poses, length, onDragStart, onClick, ...data }: ClipRowProps) {
  return (
    <button
      type="button"
      className={styles.row}
      data-kind={kind}
      data-stub="ClipRow"
      draggable={onDragStart != null}
      onDragStart={onDragStart}
      onClick={onClick}
      title={name}
      {...data}
    >
      <Icon name={icon} size={12} />
      <span className={styles.name}>{name}</span>
      {poses}
      {length && <span className={styles.len}>{length}</span>}
    </button>
  );
}
