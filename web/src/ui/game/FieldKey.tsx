import { Icon, type IconName } from '../Icon';
import styles from './FieldKey.module.css';

/** 输入胶囊样子的键（.g-input 当按钮用，如话题栏底部的「新话题 ＋」）：高 30 的白胶囊，文字靠左，图标在右端，影在正下方。 */
export interface FieldKeyProps {
  /** 键上的字 */
  children: string;
  /** 右端图标 */
  icon?: IconName;
  /** 禁用 */
  disabled?: boolean;
  /** 禁用原因，作为 tooltip（禁用时必给） */
  disabledReason?: string;
  /** 点击 */
  onClick: () => void;
}

export function FieldKey({ children, icon, disabled, disabledReason, onClick }: FieldKeyProps) {
  return (
    <span className={styles.key} data-stub="FieldKey" data-depth="" title={disabled ? disabledReason : undefined}>
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
        {icon && <Icon name={icon} size={16} />}
      </button>
    </span>
  );
}
