import { Icon } from '../Icon';
import styles from './RoundKey.module.css';

/** 圆键 */
export interface RoundKeyProps {
  kind: 'back' | 'close';
  label: string;
  onClick: () => void;
  size?: 40 | 32;
}

// The back glyph is the whole face (a disc with the arrow cut out); the ✕ sits on a face the CSS draws.
const GLYPH = { back: { 40: 32, 32: 24 }, close: { 40: 16, 32: 14 } } as const;

export function RoundKey({ kind, label, onClick, size = 40 }: RoundKeyProps) {
  return (
    <button type="button" className={styles.key} data-kind={kind} data-size={size} aria-label={label} title={label} onClick={onClick} data-stub="RoundKey">
      <Icon name={kind} size={GLYPH[kind][size]} />
    </button>
  );
}
