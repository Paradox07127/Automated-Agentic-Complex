import type { CSSProperties, ReactNode } from 'react';
import styles from './DeckBar.module.css';

/** 角色面板下的操作台（.cr-deck）：面板宽的 46 高深色条，左边一句「选中 X」，右边一排控件，最右放黄键；桌面播放时顶边一条黄色进度线，循环时是流动的黄斜纹。 */
export interface DeckBarProps {
  /** 读屏名称 */
  label: string;
  /** 左边占满剩余宽的一句（选中的是谁）；名字包在 <b> 里 */
  now?: ReactNode;
  /** 0–1：顶边黄线的长度；不给不画 */
  progress?: number | null;
  /** 循环播放中：顶边是流动的黄斜纹 */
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
