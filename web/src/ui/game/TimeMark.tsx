import styles from './TimeMark.module.css';

/** 消息之间的时间线：居中一行浅色小字（「今天 14:22」），一段安静之后才出现。 */
export interface TimeMarkProps {
  /** 写好的时间 */
  children: string;
}

export function TimeMark({ children }: TimeMarkProps) {
  return (
    <p className={styles.time} data-stub="TimeMark">
      {children}
    </p>
  );
}
