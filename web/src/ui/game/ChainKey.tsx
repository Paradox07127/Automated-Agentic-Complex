import { KitGlyph } from './KitGlyph';
import styles from './ChainKey.module.css';

/** 页签条右端的深色方键（.cr-graph） */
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
        <KitGlyph name="charfomation_icon" size={20} />
        <span className={styles.label}>{label}</span>
        <i className={styles.ex} aria-hidden="true" />
      </button>
    </span>
  );
}
