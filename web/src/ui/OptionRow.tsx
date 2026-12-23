import { useRef } from 'react';
import { gameClips } from '../design/gameClips.generated';
import { Icon } from './Icon';
import { useToggleClip } from './ToggleClip';
import styles from './OptionRow.module.css';

export interface OptionRowProps {
  label: string;
  selected?: boolean;
  onClick?: () => void;
}

export function OptionRow({ label, selected = false, onClick }: OptionRowProps) {
  const ref = useRef<HTMLButtonElement>(null);
  useToggleClip(ref, selected, gameClips.snsCellSelectIn, null);
  return (
    <button ref={ref} type="button" role="option" aria-selected={selected} className={styles.opt} data-stub="OptionRow" onClick={onClick}>
      <span className={styles.face} data-g="sel" aria-hidden="true" />
      <span className={styles.frame} data-g="selFrame" aria-hidden="true" />
      <span className={styles.dot}>{selected && <Icon name="check" size={14} />}</span>
      <span className={styles.label}>{label}</span>
    </button>
  );
}
