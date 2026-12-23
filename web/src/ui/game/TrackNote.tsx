import type { ReactNode } from 'react';
import styles from './TrackNote.module.css';

/** 任务追踪（.g-track） */
export interface TrackNoteProps {
  title: string;
  tag?: string;
  step?: ReactNode;
  count?: string;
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
