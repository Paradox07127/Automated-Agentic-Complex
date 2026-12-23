import { Icon, type IconName } from '../Icon';
import styles from './FieldKey.module.css';

/** 输入胶囊样子的键（.g-input 当按钮用，如话题栏底部的「新话题 ＋」） */
export interface FieldKeyProps {
  children: string;
  icon?: IconName;
  disabled?: boolean;
  /** 禁用原因，作为 tooltip（禁用时必给） */
  disabledReason?: string;
  onClick: () => void;
}

export function FieldKey({ children, icon, disabled, disabledReason, onClick }: FieldKeyProps) {
  return (
    <span className={styles.key} data-stub="FieldKey" title={disabled ? disabledReason : undefined}>
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
        {icon && <Icon name={icon} size={16} />}
      </button>
    </span>
  );
}
