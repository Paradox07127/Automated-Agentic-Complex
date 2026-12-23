import styles from './MissionHead.module.css';

/** 任务列表的分组头（.g-sec.w） */
export interface MissionHeadProps {
  title: string;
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
