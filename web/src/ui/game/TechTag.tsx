import type { ReactNode } from 'react';
import styles from './TechTag.module.css';

/** 科技树节点右上角的橙色小牌：这个功能现在为什么用不了 */
export interface TechTagProps {
  children: ReactNode;
}

export function TechTag({ children }: TechTagProps) {
  return (
    <span className={styles.tag} data-stub="TechTag">
      {children}
    </span>
  );
}
