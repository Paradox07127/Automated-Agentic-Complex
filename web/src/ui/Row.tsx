import { useId, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from 'react';
import styles from './Row.module.css';

export interface RowProps {
  title: ReactNode;
  sub?: ReactNode;
  /** A line of its own under `sub`, so it takes no width from the title. */
  tag?: ReactNode;
  /** 左侧 40 px 图标位（任务类别图标），右边一道细竖线 */
  icon?: ReactNode;
  category?: 'mission' | 'neutral' | 'none' | 'yours' | 'doing' | 'timed';
  attention?: boolean;
  height?: 'task' | 'compact';
  badge?: ReactNode;
  right?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  onClick?: (e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => void;
  tip?: string;
  track?: string;
  ref?: Ref<HTMLDivElement>;
  [data: `data-${string}`]: string | number | boolean | undefined;
}

export function Row({ title, sub, tag, icon, category = 'none', attention, height = 'task', badge, right, selected, disabled, disabledReason, onClick, tip, track, ref, ...data }: RowProps) {
  const reasonId = useId();
  const activate = disabled ? undefined : onClick;
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!e.repeat) activate?.(e);
    }
  };
  return (
    <div
      {...data}
      ref={ref}
      role={onClick && 'button'}
      tabIndex={onClick && 0}
      className={styles.row}
      data-stub="Row"
      data-category={category}
      data-attention={attention || undefined}
      data-height={height}
      data-theme={selected ? undefined : 'dark'}
      aria-pressed={onClick && !!selected}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled && disabledReason ? reasonId : undefined}
      title={disabled ? disabledReason : tip}
      onClick={activate}
      onKeyDown={onClick && onKeyDown}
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
          {tag && <span className={styles.tag}>{tag}</span>}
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
