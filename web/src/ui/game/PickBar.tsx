import type { ReactNode } from 'react';
import styles from './PickBar.module.css';

/** 多选时列表上方的深色条（.cr-multi） */
export interface PickBarProps {
  label: string;
  count: ReactNode;
  actions: ReactNode;
}

export function PickBar({ label, count, actions }: PickBarProps) {
  return (
    <div role="toolbar" aria-label={label} className={styles.bar} data-stub="PickBar" data-depth="" data-theme="dark">
      <span className={styles.count}>{count}</span>
      <span className={styles.sp} />
      {actions}
    </div>
  );
}

/** 多选行左格里的勾选框（.cr-ck） */
export interface PickBoxProps {
  picked: boolean;
  locked?: boolean;
}

export function PickBox({ picked, locked }: PickBoxProps) {
  return <i className={styles.box} data-stub="PickBox" data-picked={picked || undefined} data-locked={locked || undefined} aria-hidden="true" />;
}
