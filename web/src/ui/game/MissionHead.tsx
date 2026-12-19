import styles from './MissionHead.module.css';

/** 任务列表的分组头（.g-sec.w）：黄竖条、白字标题、深色计数块，其后一条细线，右端一段刻线收尾。 */
export interface MissionHeadProps {
  /** 标题 */
  title: string;
  /** 这一组的条数 */
  count: number;
}

export function MissionHead({ title, count }: MissionHeadProps) {
  return (
    <div className={styles.head} data-stub="MissionHead" role="heading" aria-level={3}>
      {title}
      <b className={`${styles.cnt} num`}>{count}</b>
      <i className={styles.end} aria-hidden="true" />
    </div>
  );
}
