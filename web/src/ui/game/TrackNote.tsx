import type { ReactNode } from 'react';
import styles from './TrackNote.module.css';

/** 任务追踪（.g-track）：桌面上无底板的白字，带字影。可选蓝色小标签，黄色追踪圈加任务名，方框加当前一步（进度黄字），淡黄一行等你的事。 */
export interface TrackNoteProps {
  /** 任务名 */
  title: string;
  /** 小标签（「她在做」），蓝底向右淡出 */
  tag?: string;
  /** 当前一步 */
  step?: ReactNode;
  /** 当前一步后的进度（「4/5」），黄字 */
  count?: string;
  /** 等你的事，淡黄小字 */
  need?: ReactNode;
}

export function TrackNote({ title, tag, step, count, need }: TrackNoteProps) {
  return (
    <div className={styles.track} data-stub="TrackNote">
      {tag != null && <div className={styles.tag}>{tag}</div>}
      <div className={styles.h}>{title}</div>
      {step != null && (
        <div className={styles.s}>
          {step}
          {count != null && <em className="num"> {count}</em>}
        </div>
      )}
      {need != null && <div className={styles.d}>{need}</div>}
    </div>
  );
}
