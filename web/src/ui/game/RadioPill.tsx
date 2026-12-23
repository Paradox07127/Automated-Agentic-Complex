import { RadioDot } from '../RadioDot';
import styles from './RadioPill.module.css';

/** 单选胶囊（提问卡的选项 .t-opt） */
export interface RadioPillProps {
  label: string;
  checked: boolean;
  onSelect: () => void;
  disabled?: boolean;
}

export function RadioPill({ label, checked, onSelect, disabled }: RadioPillProps) {
  return (
    <label className={styles.pill} data-stub="RadioPill" data-depth="" data-on={checked ? '' : undefined} data-off={disabled ? '' : undefined}>
      <RadioDot size="sm" tone="paper" checked={checked} label={label} disabled={disabled} onSelect={onSelect} />
      {label}
    </label>
  );
}
