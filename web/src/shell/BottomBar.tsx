import type { ReactNode } from 'react';
import styles from './BottomBar.module.css';

/** The zones of the shell's bottom bar: key hints or filters at the left, the page's actions at the right (its main one last). */
export interface BottomBarZones {
  /** Key hints, filters, a tool page's range switch. */
  lead?: ReactNode;
  /** Page-level actions, the main one last. */
  actions?: ReactNode;
}

export function BottomBar({ lead, actions }: BottomBarZones) {
  return (
    <div className={styles.bar} data-bottom-zones="">
      {lead != null && <div className={styles.lead}>{lead}</div>}
      {actions != null && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
