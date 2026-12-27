import type { ReactNode } from 'react';
import styles from './PalRow.module.css';

/** 搜索窗口的结果行（百科列表行缩到 34 高） */
export interface PalRowProps {
  id: string;
  icon?: ReactNode;
  label: string;
  hint?: string;
  keys?: ReactNode;
  selected: boolean;
  disabled?: boolean;
  onHover: () => void;
  onPress: () => void;
}

export function PalRow({ id, icon, label, hint, keys, selected, disabled, onHover, onPress }: PalRowProps) {
  return (
    <button
      type="button"
      role="option"
      id={id}
      className={styles.row}
      data-stub="PalRow"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-theme={selected ? 'dark' : undefined}
      onMouseMove={selected ? undefined : onHover}
      onClick={onPress}
    >
      <i className={styles.yb} aria-hidden="true" />
      {icon != null && (
        <span className={styles.ic} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className={styles.label}>{label}</span>
      {hint && <span className={styles.hint} title={hint}>{hint}</span>}
      <span className={styles.keys}>{keys}</span>
    </button>
  );
}
