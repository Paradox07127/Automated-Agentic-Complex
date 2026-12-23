import { RadioDot } from '../RadioDot';
import styles from './RadioPill.module.css';

/** 单选胶囊（提问卡的选项 .t-opt） */
export interface RadioPillProps {
  label: string;
  checked: boolean;
  onSelect: () => void;
}

export function RadioPill({ label, checked, onSelect }: RadioPillProps) {
  return (
    <label className={styles.pill} data-stub="RadioPill" data-on={checked ? '' : undefined}>
      <RadioDot size="sm" tone="paper" checked={checked} label={label} onSelect={onSelect} />
      {label}
    </label>
  );
}
