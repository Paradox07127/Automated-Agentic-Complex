import type { ReactNode } from 'react';
import styles from './PalList.module.css';

/** 命令面板的浅色纸板（.k-pal）上的一组结果 */
export interface PalListProps {
  label: string;
  children?: ReactNode;
  empty?: string;
}

export function PalList({ label, children, empty }: PalListProps) {
  return (
    <div className={styles.panel} data-stub="PalList" data-theme="light">
      <div className={styles.group} aria-hidden="true">
        {label}
      </div>
      <div className={styles.list} role="listbox" aria-label={label}>
        {children}
        {empty && <p className={styles.empty}>{empty}</p>}
      </div>
    </div>
  );
}
