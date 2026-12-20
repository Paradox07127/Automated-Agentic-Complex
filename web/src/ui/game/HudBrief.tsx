import type { Key, ReactNode } from 'react';
import styles from './HudBrief.module.css';

export interface HudBriefProps {
  heading: string;
  count?: string;
  /** A new value restarts the target's ripple; the text's live region stays mounted so screen readers read the change. */
  pulse?: Key;
  children?: ReactNode;
}

/** An anchored instruction in the current page, also used by the desktop canvas.
 * The owner supplies the target, lifetime and actions. Text stays in the DOM. */
export function HudBrief({ heading, count, pulse, children }: HudBriefProps) {
  return (
    <span className={styles.brief} data-stub="HudBrief">
      <span className={styles.head}>
        <span key={pulse} aria-hidden="true" className={styles.target} />
        <strong>{heading}</strong>
        {count && <span className={styles.count} aria-hidden="true">{count}</span>}
      </span>
      {children && <span className={styles.content} aria-live="polite">{children}</span>}
    </span>
  );
}
