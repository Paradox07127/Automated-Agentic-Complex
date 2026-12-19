import type { ReactNode } from 'react';
import styles from './PopWin.module.css';

/**
 * 桌面上的小号黄标题带窗（.d-appr .g-pop）：不是弹窗，不挡别的东西。黄带 36 高，左端标题、右端一段小字（如倒计时）；
 * 浅灰正文；按钮骑在下沿、一半在窗外；关闭键骑在右上角外缘。四角 12 px 圆角，影在正下方。
 */
export interface PopWinProps {
  /** 黄带上的标题，拖动它移动窗口 */
  title: ReactNode;
  /** 黄带右端的小字 */
  aside?: ReactNode;
  /** 正文：13 px 深灰字 */
  children?: ReactNode;
  /** 骑在下沿的按钮，次要在前、主操作在后 */
  actions?: ReactNode;
  /** 骑在右上角外缘的关闭键 */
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
