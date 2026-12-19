import { useRef } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { useGameClip } from '../fx/useGameClip';
import { Icon, type IconName } from '../Icon';
import { placeAt, type Box } from './WatchKey';
import styles from './TopIcon.module.css';

/** 表盘左上的平放图标：图标在上、名字在下，底下一道灰条；悬停时图标微微放大、灰条亮起、影子往右下拉长。 */
export interface TopIconProps {
  /** 在舞台上的位置和大小 */
  box: Box;
  icon: IconName;
  label: string;
  /** 手表进场动画驱动的 data-g */
  g?: string;
  /** 图标下写名字 */
  named?: boolean;
  onClick: () => void;
}

export function TopIcon({ box, icon, label, g, named, onClick }: TopIconProps) {
  const ref = useRef<HTMLButtonElement>(null);
  // prtsCardHover: forward on pointer or focus in, back on out; a press drops it to rest at once.
  const clip = useGameClip(gameClips.prtsCardHover, ref);
  const on = () => void clip.play();
  const off = () => void clip.reverse();
  return (
    <span className={styles.slot} {...placeAt(box)} data-g={g} data-stub="TopIcon">
      <button
        ref={ref}
        type="button"
        className={styles.top}
        aria-label={label}
        title={label}
        onClick={onClick}
        onPointerEnter={on}
        onPointerLeave={off}
        onFocus={on}
        onBlur={off}
        onPointerDown={() => clip.rest()}
        onPointerUp={on}
      >
        <span className={styles.topIcon} data-g="icon" data-icon={icon} aria-hidden="true">
          <Icon name={icon} size={20} />
        </span>
        {named && (
          <span className={styles.topName} data-label="" aria-hidden="true">
            {label}
          </span>
        )}
        <span className={styles.bar} aria-hidden="true">
          <span className={styles.barLit} data-g="frame" />
        </span>
      </button>
    </span>
  );
}
