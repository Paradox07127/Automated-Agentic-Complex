import { gameClips } from '../../design/gameClips.generated';
import { Icon } from '../Icon';
import { KitGlyph } from './KitGlyph';
import { placeAt, useClipHover, type Box } from './WatchKey';
import keyStyles from './WatchKey.module.css';
import styles from './TopIcon.module.css';

const SPRITE = { settings: 'ui_main_menu_option_btn', bell: 'ui_main_menu_notice_btn', mail: 'ui_main_menu_mail_btn' } as const;

/** 表盘左上的平放图标 */
export interface TopIconProps {
  box: Box;
  icon: keyof typeof SPRITE;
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
        <span className={styles.topIcon} data-g="icon">
          <KitGlyph name={SPRITE[icon]} size={30} height={26} plain={<Icon name={icon} size={20} />} />
        </span>
        <span className={styles.bar} aria-hidden="true">
          <span className={styles.barLit} data-g="frame" />
        </span>
        {dot && <span className={`${keyStyles.dot} ${styles.dot}`} data-dot="" aria-hidden="true" />}
      </button>
    </span>
  );
}
