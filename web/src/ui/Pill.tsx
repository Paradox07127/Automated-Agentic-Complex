import type { ReactNode } from 'react';
import styles from './Pill.module.css';

/** 状态签：高 20（lg 24）直角；常态灰底，进行中墨框，完成墨块，需关注黄块，提示黄框黄字，警示橙块带「▲」，失败前加「!」签，dashed 用于「推断的」。 */
export interface PillProps {
  /** 底色，默认 paper；accent 黄框黄字（当前、推荐），warn 橙块带 ▲（响应慢、快到期） */
  tone?: 'paper' | 'mission' | 'neutral' | 'success' | 'attention' | 'accent' | 'warn' | 'danger' | 'info';
  /** 高 20 / 24，默认 md */
  size?: 'md' | 'lg';
  /** 虚线描边（待确认、推断） */
  dashed?: boolean;
  /** tooltip */
  title?: string;
  /** 标签文字 */
  children: ReactNode;
}

export function Pill({ tone = 'paper', size = 'md', dashed, title, children }: PillProps) {
  return (
    <span className={styles.pill} data-stub="Pill" data-tone={tone} data-size={size} data-dashed={dashed || undefined} title={title}>
      {children}
    </span>
  );
}
