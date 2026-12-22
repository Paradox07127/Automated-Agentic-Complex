import { useId, type CSSProperties, type ReactNode } from 'react';
import styles from './AlertTip.module.css';

/** 出事提示（游戏 MachineSmartAlertNode）：深色胶囊，左边圆底黄「!」，原因，右端 ›，下面一个小三角指向出事的地方；浮在面板上，往右下投影。点了跳到出事的地方。 */
export interface AlertTipProps {
  /** 原因，一行 */
  children: ReactNode;
  /** 读屏名称（「出事的工位：3」） */
  label?: string;
  /** 小三角的横向位置（CSS 长度，相对胶囊左缘），默认居中 */
  pointAt?: string;
  onClick: () => void;
}

export function AlertTip({ children, label, pointAt, onClick }: AlertTipProps) {
  const reason = useId();
  // The label replaces the button's text as its name, so the reason is read as its description.
  return (
    <button type="button" className={styles.alert} data-stub="AlertTip" aria-label={label} aria-describedby={label ? reason : undefined} onClick={onClick} style={pointAt ? ({ '--px': pointAt } as CSSProperties) : undefined}>
      <span className={styles.ex} aria-hidden="true">
        !
      </span>
      <span id={reason} className={styles.tx}>
        {children}
      </span>
      <span className={styles.go} aria-hidden="true" />
    </button>
  );
}
