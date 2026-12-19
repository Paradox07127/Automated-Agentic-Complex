import styles from './ClockTag.module.css';

/** 任务格里的倒计时牌（.cd）：黄底方牌、墨色粗数字，紧挨任务格右端的追踪标。 */
export interface ClockTagProps {
  /** 剩余时间，例如 0:23 */
  children: string;
  /** 读屏名称，例如「还剩 0:23」 */
  label?: string;
}

export function ClockTag({ children, label }: ClockTagProps) {
  return (
    <span className={`${styles.tag} num`} data-stub="ClockTag" title={label} aria-label={label}>
      {children}
    </span>
  );
}
