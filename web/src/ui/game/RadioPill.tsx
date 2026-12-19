import { RadioDot } from '../RadioDot';
import styles from './RadioPill.module.css';

/** 单选胶囊（提问卡的选项 .t-opt）：30 高的白胶囊，左端一个深色细圈的单选圆点，点胶囊任意处等于点圆点；选中加一圈墨色细框。放在 role=radiogroup 的容器里。 */
export interface RadioPillProps {
  /** 选项文字 */
  label: string;
  /** 选中 */
  checked: boolean;
  /** 点了 */
  onSelect: () => void;
  /** 禁用 */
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
