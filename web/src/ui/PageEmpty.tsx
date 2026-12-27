import type { ReactNode } from 'react';
import styles from './PageEmpty.module.css';

/** 整页或整块板都空：淡出的大图标、两侧禁止标的一句原因、一行补充、下面的动作 */
export interface PageEmptyProps {
  mark: ReactNode;
  title?: ReactNode;
  desc?: ReactNode;
  children?: ReactNode;
}

export function PageEmpty({ mark, title, desc, children }: PageEmptyProps) {
  return (
    <div className={styles.root} data-stub="PageEmpty" role="status">
      <span className={styles.big} aria-hidden="true">
        {mark}
      </span>
      {title != null && <b>{title}</b>}
      {desc != null && <p>{desc}</p>}
      <span className={styles.shade} aria-hidden="true" />
      {children}
    </div>
  );
}
