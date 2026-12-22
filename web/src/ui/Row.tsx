import { useId, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import styles from './Row.module.css';

/** 列表行 = 任务行：暗底板右端半圆，左 4 px 类别条常显（none 只在指向时出现）；选中加浅色带与类别色斜纹，带子从右向左展开，左缘一道类别色光条外溢。右端可放追踪标 ◎。浅色主题下是不透明深板（图标格更深），选中是白板；没选中的行自带深色主题的字色。 */
export interface RowProps {
  /** 标题 */
  title: ReactNode;
  /** 副行 */
  sub?: ReactNode;
  /** 左侧 40 px 图标位（任务类别图标），右边一道细竖线 */
  icon?: ReactNode;
  /** 左类别条：角色任务 / 智能体会话；按状态：yours 黄（等你处理）、doing 蓝（她在做）、timed 绿（定时） */
  category?: 'mission' | 'neutral' | 'none' | 'yours' | 'doing' | 'timed';
  /** 「需要你」：类别条换成等你橙 */
  attention?: boolean;
  /** 高 56 / 40，默认 task */
  height?: 'task' | 'compact';
  /** 右上角标（「需要你」等） */
  badge?: ReactNode;
  /** 右侧读数或操作 */
  right?: ReactNode;
  /** 选中 */
  selected?: boolean;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因 */
  disabledReason?: string;
  /** 点击；带事件，页面可读修饰键（⌥ 点只看这一个） */
  onClick?: (e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => void;
  /** 悬停提示（禁用时让给禁用原因） */
  tip?: string;
  /** 追踪中：右端画 ◎，值是它的读屏词 */
  track?: string;
  /** 行根元素（页面把选中行滚进视野） */
  ref?: Ref<HTMLDivElement>;
  /** `data-*` 透传到行根元素（定位、跳转落点） */
  [data: `data-${string}`]: string | number | boolean | undefined;
}

export function Row({ title, sub, icon, category = 'none', attention, height = 'task', badge, right, selected, disabled, disabledReason, onClick, tip, track, ref, ...data }: RowProps) {
  const reasonId = useId();
  const activate = (e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    if (!disabled) onClick?.(e);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate(e);
    }
  };
  return (
    <div
      {...data}
      ref={ref}
      role="button"
      tabIndex={0}
      className={styles.row}
      data-stub="Row"
      data-category={category}
      data-attention={attention || undefined}
      data-height={height}
      data-theme={selected ? undefined : 'dark'}
      aria-pressed={!!selected}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled && disabledReason ? reasonId : undefined}
      title={disabled ? disabledReason : tip}
      onClick={activate}
      onKeyDown={onKeyDown}
    >
      <i className={styles.lit} data-g={selected ? 'line' : undefined} aria-hidden="true" />
      <div className={styles.inner}>
        {icon != null && (
          <span className={styles.ico} aria-hidden="true">
            {icon}
          </span>
        )}
        <div className={styles.main}>
          <span className={styles.title}>{title}</span>
          {sub && <span className={styles.sub}>{sub}</span>}
          {disabled && disabledReason && (
            <span id={reasonId} className={styles.reason}>
              {disabledReason}
            </span>
          )}
        </div>
        {(badge || right) && (
          <div className={styles.side}>
            {badge && <span className={styles.badge}>{badge}</span>}
            {right && <span className={styles.right}>{right}</span>}
          </div>
        )}
        {track && <span className={styles.trk} role="img" aria-label={track} />}
      </div>
    </div>
  );
}
