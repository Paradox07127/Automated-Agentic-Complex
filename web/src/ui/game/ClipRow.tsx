import type { DragEvent, ReactNode } from 'react';
import { Icon, type IconName } from '../Icon';
import styles from './ClipRow.module.css';

/** 片段库的一行（.mg-li）：27 高，左边 3 px 色条按来源（基础姿态白、游戏灰、导入或生成品红、触发白），图标、名字、起止姿势、小标签、时长；可拖进画布。 */
export interface ClipRowProps {
  /** 色条：base 基础姿态、game 游戏片段、own 导入或生成的、trig 触发 */
  kind: 'base' | 'game' | 'own' | 'trig';
  icon: IconName;
  name: string;
  /** 名字后的起止姿势（站 › 坐） */
  poses?: ReactNode;
  /** 品红小标签（动捕） */
  tag?: string;
  /** 行尾时长，如 1.1s */
  length?: string;
  /** 拖进画布时写入的数据；不给时不能拖 */
  onDragStart?: (e: DragEvent<HTMLButtonElement>) => void;
  onClick: () => void;
  'data-lib-item'?: string;
}

export function ClipRow({ kind, icon, name, poses, tag, length, onDragStart, onClick, ...data }: ClipRowProps) {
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
      {tag && <span className={styles.tag}>{tag}</span>}
      {length && <span className={styles.len}>{length}</span>}
    </button>
  );
}
