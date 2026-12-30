import { useState, type ReactNode } from 'react';
import { fxCalm } from './fx/motion';
import { Watcher } from './Watcher';
import styles from './PageEmpty.module.css';

/** 整页或整块板都空：淡出的大图标、两侧禁止标的一句原因、一行补充、下面的动作 */
export interface PageEmptyProps {
  mark: ReactNode;
  title?: ReactNode;
  desc?: ReactNode;
  children?: ReactNode;
}

export function PageEmpty({ mark, title, desc, children }: PageEmptyProps) {
  // About one time in ten somebody looks at the user from the empty page.
  const [egg] = useState<'eyes' | 'stray' | null>(() => (fxCalm() || Math.random() >= 0.1 ? null : Math.random() < 0.5 ? 'eyes' : 'stray'));
  return (
    <div className={styles.root} data-stub="PageEmpty" role="status">
      <span className={styles.big} aria-hidden="true">
        {mark}
      </span>
      {egg && <Watcher kind={egg} />}
      {title != null && <b>{title}</b>}
      {desc != null && <p>{desc}</p>}
      <span className={styles.shade} aria-hidden="true" />
      {children}
    </div>
  );
}
