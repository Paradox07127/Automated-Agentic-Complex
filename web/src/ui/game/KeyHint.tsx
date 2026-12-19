import { Kbd } from '../Kbd';
import styles from './KeyHint.module.css';

/** 底栏的键位提示（.a-hint）：一个键帽加一句它做什么，小字淡色；点它和按那个键一样。键由页面监听。 */
export interface KeyHintProps {
  /** 键帽文字，例如 F */
  keyCap: string;
  /** 做什么 */
  label: string;
  /** 点了（与按键相同） */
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
