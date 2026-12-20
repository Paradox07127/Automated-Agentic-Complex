import type { ReactNode } from 'react';
import styles from './PalList.module.css';

/** 命令面板的浅色纸板（.k-pal）上的一组结果：灰色组名，下面是 PalRow；两种主题下都是浅色纸板。没有结果时写 empty。 */
export interface PalListProps {
  /** 组名，也是 listbox 的读屏名称 */
  label: string;
  /** PalRow 们 */
  children?: ReactNode;
  /** 没有行时的一句话 */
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
