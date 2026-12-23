import { useId, type CSSProperties, type ReactNode } from 'react';
import styles from './AlertTip.module.css';

/** 出事提示（游戏 MachineSmartAlertNode） */
export interface AlertTipProps {
  children: ReactNode;
  label: string;
  pointAt?: string;
  onClick: () => void;
}

export function AlertTip({ children, label, pointAt, onClick }: AlertTipProps) {
  const reason = useId();
  return (
    <button type="button" className={styles.alert} data-stub="AlertTip" aria-label={label} aria-describedby={reason} onClick={onClick} style={pointAt ? ({ '--px': pointAt } as CSSProperties) : undefined}>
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
