import type { ReactNode } from 'react';
import styles from './PalRow.module.css';

/** 命令面板的结果行（百科列表行缩到 34 高）：浅灰板右端一列斜纹；左图标、名称、灰色说明，右端键帽；选中时换成百科的选中板、浅色字、左侧黄竖条。是 listbox 里的一个 option，撑满所在的列。 */
export interface PalRowProps {
  /** option 的 id（输入框的 aria-activedescendant 指它） */
  id: string;
  /** 左端图标 */
  icon?: ReactNode;
  /** 名称 */
  label: string;
  /** 名称后的说明（类别、状态、用不了的原因） */
  hint?: string;
  /** 右端键帽 */
  keys?: ReactNode;
  /** 键盘或指针当前指着的行 */
  selected: boolean;
  /** 用不了：灰字，点了不做事 */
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
      onMouseEnter={onHover}
      onClick={onPress}
    >
      <i className={styles.yb} aria-hidden="true" />
      {icon != null && (
        <span className={styles.ic} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className={styles.label}>{label}</span>
      {hint && <span className={styles.hint}>{hint}</span>}
      <span className={styles.keys}>{keys}</span>
    </button>
  );
}
