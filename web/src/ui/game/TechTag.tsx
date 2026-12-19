import type { ReactNode } from 'react';
import styles from './TechTag.module.css';

/** 科技树节点右上角的小牌（功能画布节点的开、关、缺前提）：16 高的胶囊，开着黄底粗体墨色，关着深灰底淡白字，缺前提橙底白字。 */
export interface TechTagProps {
  /** lit 开着、off 关着、lock 缺前提 */
  state: 'lit' | 'off' | 'lock';
  /** 牌上的字 */
  children: ReactNode;
}

export function TechTag({ state, children }: TechTagProps) {
  return (
    <span className={styles.tag} data-stub="TechTag" data-depth="" data-state={state}>
      {children}
    </span>
  );
}
