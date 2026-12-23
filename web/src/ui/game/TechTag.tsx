import type { ReactNode } from 'react';
import styles from './TechTag.module.css';

/** 科技树节点右上角的小牌（功能画布节点的开、关、缺前提） */
export interface TechTagProps {
  state: 'lit' | 'off' | 'lock';
  children: ReactNode;
}

export function TechTag({ state, children }: TechTagProps) {
  return (
    <span className={styles.tag} data-stub="TechTag" data-depth="" data-state={state}>
      {children}
    </span>
  );
}
