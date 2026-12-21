import { gameClips } from '../../design/gameClips.generated';
import { Icon, type IconName } from '../Icon';
import { placeAt, useClipHover, type Box } from './WatchKey';
import keyStyles from './WatchKey.module.css';
import styles from './TopIcon.module.css';

/** 表盘左上的平放图标：图标在上，底下一道灰条；悬停时图标微微放大、灰条亮起、影子往右下拉长。 */
export interface TopIconProps {
  /** 在舞台上的位置和大小 */
  box: Box;
  icon: IconName;
  label: string;
  /** 右上角的红点；它的意思写进 label */
  dot?: boolean;
  /** 手表进场动画驱动的 data-g */
  g?: string;
  onClick: () => void;
}

export function TopIcon({ box, icon, label, dot, g, onClick }: TopIconProps) {
  const hover = useClipHover<HTMLButtonElement>(gameClips.prtsCardHover);
  return (
    <span className={styles.slot} {...placeAt(box)} data-g={g} data-stub="TopIcon">
      <button type="button" className={styles.top} aria-label={label} title={label} onClick={onClick} {...hover}>
        <span className={styles.topIcon} data-g="icon" data-icon={icon} aria-hidden="true">
          <Icon name={icon} size={20} />
        </span>
        <span className={styles.bar} aria-hidden="true">
          <span className={styles.barLit} data-g="frame" />
        </span>
        {dot && <span className={`${keyStyles.dot} ${styles.dot}`} data-dot="" aria-hidden="true" />}
      </button>
    </span>
  );
}
