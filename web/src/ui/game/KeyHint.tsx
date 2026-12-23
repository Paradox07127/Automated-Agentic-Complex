import { Kbd } from '../Kbd';
import styles from './KeyHint.module.css';

/** 底栏的键位提示（.a-hint） */
export interface KeyHintProps {
  keyCap: string;
  label: string;
  onClick: () => void;
}

export function KeyHint({ keyCap, label, onClick }: KeyHintProps) {
  return (
    <button type="button" className={styles.hint} data-stub="KeyHint" aria-label={label} aria-keyshortcuts={keyCap} onClick={onClick}>
      <Kbd>{keyCap}</Kbd>
      {label}
    </button>
  );
}
