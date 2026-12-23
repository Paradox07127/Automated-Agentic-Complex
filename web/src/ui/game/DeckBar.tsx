import type { CSSProperties, ReactNode } from 'react';
import styles from './DeckBar.module.css';

/** 角色面板下的操作台（.cr-deck） */
export interface DeckBarProps {
  label: string;
  now?: ReactNode;
  /** 0–1：顶边黄线的长度；不给不画 */
  progress?: number | null;
  looping?: boolean;
  children: ReactNode;
}

export function DeckBar({ label, now, progress, looping, children }: DeckBarProps) {
  const p = progress == null ? null : Math.min(1, Math.max(0, progress));
  return (
    <div role="group" aria-label={label} className={styles.bar} data-stub="DeckBar" data-theme="dark">
      {looping ? (
        <i className={styles.prog} data-looping="" aria-hidden="true" />
      ) : (
        p != null && <i className={styles.prog} style={{ '--p': p } as CSSProperties} aria-hidden="true" />
      )}
      <span className={styles.now}>{now}</span>
      {children}
    </div>
  );
}
