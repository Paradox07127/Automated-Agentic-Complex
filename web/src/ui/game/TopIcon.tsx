import { gameClips } from '../../design/gameClips.generated';
import { Icon, type IconName } from '../Icon';
import { placeAt, useClipHover, type Box } from './WatchKey';
import keyStyles from './WatchKey.module.css';
import styles from './TopIcon.module.css';

/** 表盘左上的平放图标 */
export interface TopIconProps {
  box: Box;
  icon: IconName;
  label: string;
  dot?: boolean;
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
