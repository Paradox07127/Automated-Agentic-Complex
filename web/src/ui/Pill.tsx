import type { ReactNode } from 'react';
import styles from './Pill.module.css';

/** 胶囊标签：高 17（lg 20），六种颜色：需关注黄，进行中和角色任务蓝，常态和完成灰，失败红，警示橙，她做的 / 生成的绿；accent 是黄框黄字（当前、推荐），dashed 用于「推断的」。
 *  颜色只重复状态，不画符号：文字本身要说出状态（要「!」「▲」时写进文字）。 */
export interface PillProps {
  /** 底色，默认 paper；accent 黄框黄字（当前、推荐），warn 橙块（响应慢、快到期），made 绿（来源：她做的、生成的） */
  tone?: 'paper' | 'mission' | 'neutral' | 'success' | 'attention' | 'accent' | 'warn' | 'danger' | 'info' | 'made';
  /** 高 17 / 20，默认 md */
  size?: 'md' | 'lg';
  /** 虚线描边（待确认、推断） */
  dashed?: boolean;
  /** tooltip */
  title?: string;
  /** 标签文字 */
  children: ReactNode;
}

/** The capsule hue of each tone; StatusTag maps its states onto the same five. */
const PILL_HUE = {
  paper: 'grey',
  neutral: 'grey',
  success: 'grey',
  mission: 'blue',
  info: 'blue',
  attention: 'yellow',
  accent: 'yellow',
  warn: 'orange',
  danger: 'red',
  made: 'green',
} as const satisfies Record<NonNullable<PillProps['tone']>, string>;

export function Pill({ tone = 'paper', size = 'md', dashed, title, children }: PillProps) {
  return (
    <span
      className={styles.pill}
      data-stub="Pill"
      data-tone={tone}
      data-hue={PILL_HUE[tone]}
      data-line={tone === 'accent' || undefined}
      data-size={size}
      data-dashed={dashed || undefined}
      title={title}
    >
      {children}
    </span>
  );
}
