import { Icon, type IconName } from '../Icon';
import { placeAt, type Box } from './WatchKey';
import styles from './TopIcon.module.css';

/** 表盘左上的平放图标：图标在上、名字在下，底下一道灰条；悬停发光。 */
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
  return (
    <span className={styles.slot} {...placeAt(box)} data-g={g} data-stub="TopIcon">
      <button type="button" className={styles.top} aria-label={label} title={label} onClick={onClick}>
        <span className={styles.topIcon} aria-hidden="true">
          <Icon name={icon} size={20} />
        </span>
        {named && (
          <span className={styles.topName} data-label="" aria-hidden="true">
            {label}
          </span>
        )}
        <span className={styles.bar} aria-hidden="true" />
      </button>
    </span>
  );
}
