import type { ReactNode } from 'react';
import styles from './HudBrief.module.css';

export interface HudBriefProps {
  heading: string;
  count?: string;
  children?: ReactNode;
}

/** An anchored instruction in the current page, also used by the desktop canvas.
 * The owner supplies the target, lifetime and actions. Text stays in the DOM. */
export function HudBrief({ heading, count, children }: HudBriefProps) {
  return (
    <span className={styles.brief} data-stub="HudBrief">
      <span className={styles.head}>
        <span aria-hidden="true" className={styles.target} />
        <strong>{heading}</strong>
        {count && <span className={styles.count}>{count}</span>}
      </span>
      {children && <span className={styles.content} aria-live="polite">{children}</span>}
    </span>
  );
}
