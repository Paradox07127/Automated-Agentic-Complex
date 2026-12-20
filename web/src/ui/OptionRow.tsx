import { useLayoutEffect, useRef } from 'react';
import { gameClips } from '../design/gameClips.generated';
import { Icon } from './Icon';
import { startClip } from './ToggleClip';
import styles from './OptionRow.module.css';

/** 选项胶囊：提问卡的选项；照游戏对话选项，左端圆点放勾，悬停和键盘焦点加白框，选中换实心胶囊并在外缘加一圈框。 */
export interface OptionRowProps {
  /** 文字 */
  label: string;
  /** 选中 */
  selected?: boolean;
  /** 高 36 / 26，默认 main */
  size?: 'main' | 'desk';
  /** 点击 */
  onClick?: () => void;
}

export function OptionRow({ label, selected = false, size = 'main', onClick }: OptionRowProps) {
  const ref = useRef<HTMLButtonElement>(null);
  // snsCellSelectIn when the option becomes the chosen one: the face fades in, the outer frame flickers on.
  const was = useRef(selected);
  useLayoutEffect(() => {
    if (was.current === selected) return;
    was.current = selected;
    if (selected) startClip(gameClips.snsCellSelectIn, ref.current);
  }, [selected]);
  const mark = selected ? 'check' : null;
  return (
    <button ref={ref} type="button" role="option" aria-selected={selected} className={styles.opt} data-stub="OptionRow" data-size={size} onClick={onClick}>
      <span className={styles.face} data-g="sel" aria-hidden="true" />
      <span className={styles.frame} data-g="selFrame" aria-hidden="true" />
      <span className={styles.dot}>{mark && <Icon name={mark} size={size === 'desk' ? 12 : 14} />}</span>
      <span className={styles.label}>{label}</span>
    </button>
  );
}
