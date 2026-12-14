import { useLayoutEffect, useRef } from 'react';
import { gameClips } from '../design/gameClips.generated';
import { Icon, type IconName } from './Icon';
import { Kbd } from './Kbd';
import { playClip } from './ToggleClip';
import styles from './OptionRow.module.css';

/** 选项胶囊：通讯条按钮、提问卡选项、快捷回复共用；照游戏对话选项，左端圆点放图标或勾，悬停和键盘焦点加白框，选中换实心胶囊并在外缘加一圈框。 */
export interface OptionRowProps {
  /** 文字 */
  label: string;
  /** 左侧图标 */
  icon?: IconName;
  /** 选中 */
  selected?: boolean;
  /** 高 36 / 26，默认 main */
  size?: 'main' | 'desk';
  /** 键帽 */
  kbd?: string;
  /** 点击 */
  onClick?: () => void;
}

export function OptionRow({ label, icon, selected = false, size = 'main', kbd, onClick }: OptionRowProps) {
  const ref = useRef<HTMLButtonElement>(null);
  // snsCellSelectIn when the option becomes the chosen one: the face fades in, the outer frame flickers on.
  const was = useRef(selected);
  useLayoutEffect(() => {
    if (was.current === selected) return;
    was.current = selected;
    if (selected) playClip(gameClips.snsCellSelectIn, ref.current);
  }, [selected]);
  const mark = icon ?? (selected ? 'check' : null);
  return (
    <button ref={ref} type="button" role="option" aria-selected={selected} className={styles.opt} data-stub="OptionRow" data-size={size} data-icon={icon} onClick={onClick}>
      <span className={styles.face} data-g="sel" aria-hidden="true" />
      <span className={styles.frame} data-g="selFrame" aria-hidden="true" />
      <span className={styles.dot}>{mark && <Icon name={mark} size={size === 'desk' ? 12 : 14} />}</span>
      <span className={styles.label}>{label}</span>
      {kbd && (
        <span className={styles.kbd} aria-hidden="true">
          <Kbd>{kbd}</Kbd>
        </span>
      )}
    </button>
  );
}
