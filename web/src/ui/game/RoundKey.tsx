import { Icon } from '../Icon';
import styles from './RoundKey.module.css';

/** 圆键 */
export interface RoundKeyProps {
  kind: 'back' | 'close';
  label: string;
  onClick: () => void;
  size?: 40 | 32;
}

export function RoundKey({ kind, label, onClick, size = 40 }: RoundKeyProps) {
  return (
    <button type="button" className={styles.key} data-kind={kind} data-size={size} aria-label={label} title={label} onClick={onClick} data-stub="RoundKey">
      <Icon name={kind} size={16} />
    </button>
  );
}
