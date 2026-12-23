import styles from './ClockTag.module.css';

/** 任务格里的倒计时牌（.cd） */
export interface ClockTagProps {
  children: string;
  label?: string;
}

export function ClockTag({ children, label }: ClockTagProps) {
  return (
    <span className={`${styles.tag} num`} data-stub="ClockTag" title={label} aria-label={label}>
      {children}
    </span>
  );
}
