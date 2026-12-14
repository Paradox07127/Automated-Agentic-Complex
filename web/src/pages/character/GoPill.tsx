import { Icon, type IconName } from '../../ui';
import styles from './GoPill.module.css';

/** 深色次要胶囊（游戏「干员教学」键）：半透明深灰胶囊，左端一个探出胶囊的大图标，白字，右端 »；打开别处的入口用。 */
export function GoPill({ icon, children, onClick }: { icon: IconName; children: string; onClick: () => void }) {
  return (
    <span className={styles.go}>
      <button type="button" onClick={onClick}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name={icon} size={24} />
        </span>
        <span className={styles.label}>{children}</span>
        <svg className={styles.chev} viewBox="0 0 12 10" width="12" height="10" aria-hidden="true" focusable="false">
          <path d="M1 1l4 4-4 4M6 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
    </span>
  );
}
