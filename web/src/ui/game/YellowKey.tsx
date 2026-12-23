import { Icon, type IconName } from '../Icon';
import styles from './YellowKey.module.css';

/** 黄色方键（菜单栏控制台的「打开主窗口」） */
export interface YellowKeyProps {
  label: string;
  icon: IconName;
  autoFocus?: boolean;
  onClick?: () => void;
}

export function YellowKey({ label, icon, autoFocus, onClick }: YellowKeyProps) {
  return (
    <button type="button" className={styles.key} data-stub="YellowKey" autoFocus={autoFocus} onClick={onClick}>
      <span className={styles.tall}>
        <span className={styles.top}>
          <span className={styles.ki}>
            <Icon name={icon} size={16} />
          </span>
        </span>
        <span className={styles.lbl}>{label}</span>
      </span>
    </button>
  );
}
