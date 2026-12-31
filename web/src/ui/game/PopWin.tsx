import type { ReactNode } from 'react';
import styles from './PopWin.module.css';

/** 桌面上的小号黄标题带窗（.d-appr .g-pop） */
export interface PopWinProps {
  title: string;
  aside?: ReactNode;
  /** 正文：13 px 深灰字 */
  children?: ReactNode;
  actions?: ReactNode;
  close?: ReactNode;
  /** Drawn from the window's bottom edge, under its keys. */
  tail?: ReactNode;
}

export function PopWin({ title, aside, children, actions, close, tail }: PopWinProps) {
  return (
    <div className={styles.card} data-stub="PopWin" data-actions={actions ? '' : undefined}>
      <section className={styles.win} data-theme="light">
        {tail}
        <p className={styles.band} data-drag="">
          <span className={styles.title} title={title}>
            {title}
          </span>
          {aside != null && <span className={styles.aside}>{aside}</span>}
          {close && <span className={styles.close}>{close}</span>}
        </p>
        <div className={styles.body}>{children}</div>
      </section>
      {actions && <div className={styles.acts}>{actions}</div>}
    </div>
  );
}
