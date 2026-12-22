import { Icon } from '../Icon';
import styles from './ChainKey.module.css';

/** 页签条右端的深色方键（.cr-graph）：黄色编队图标、名字、右上斜出箭头，打开占满整页的编辑器（动作编排）。不可用时变灰，悬停写原因。 */
export interface ChainKeyProps {
  label: string;
  onClick: () => void;
  /** 不可用的原因；给了就禁用 */
  disabledReason?: string | undefined;
}

export function ChainKey({ label, onClick, disabledReason }: ChainKeyProps) {
  return (
    <span className={styles.key} data-stub="ChainKey">
      <button type="button" disabled={disabledReason != null} title={disabledReason} aria-description={disabledReason} onClick={onClick}>
        <span className={styles.ic} aria-hidden="true">
          <Icon name="hub" size={20} />
        </span>
        <span className={styles.label}>{label}</span>
        <i className={styles.ex} aria-hidden="true" />
      </button>
    </span>
  );
}
