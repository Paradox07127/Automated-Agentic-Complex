import styles from './TimeMark.module.css';

/** 消息之间的时间线 */
export interface TimeMarkProps {
  children: string;
}

export function TimeMark({ children }: TimeMarkProps) {
  return (
    <p className={styles.time} data-stub="TimeMark">
      {children}
    </p>
  );
}
