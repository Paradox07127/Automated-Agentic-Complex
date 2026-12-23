import type { ReactNode } from 'react';
import styles from './PopWin.module.css';

/** 桌面上的小号黄标题带窗（.d-appr .g-pop） */
export interface PopWinProps {
  title: ReactNode;
  aside?: ReactNode;
  /** 正文：13 px 深灰字 */
  children?: ReactNode;
  actions?: ReactNode;
  close?: ReactNode;
}

export function PopWin({ title, aside, children, actions, close }: PopWinProps) {
  return (
    <div className={styles.card} data-stub="PopWin" data-actions={actions ? '' : undefined}>
      <section className={styles.win} data-theme="light" data-depth="">
        <p className={styles.band} data-drag="">
          {title}
          {aside != null && <span className={styles.aside}>{aside}</span>}
        </p>
        <div className={styles.body}>{children}</div>
        {close && <span className={styles.close}>{close}</span>}
      </section>
      {actions && <div className={styles.acts}>{actions}</div>}
    </div>
  );
}
