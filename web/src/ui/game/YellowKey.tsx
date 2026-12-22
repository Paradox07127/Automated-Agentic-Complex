import { Icon, type IconName } from '../Icon';
import styles from './YellowKey.module.css';

/** 黄色方键（菜单栏控制台的「打开主窗口」）：黄外圈、深色细线、带等高线纹的黄面的圆角矩形，图标在深色圆里，字在下；一屏只放一个。横向的黄色主操作用 Btn primary。 */
export interface YellowKeyProps {
  /** 字 */
  label: string;
  /** 深色块里的图标，默认 play */
  icon?: IconName;
  /** 打开时就落焦点（菜单栏弹窗的「打开主窗口」） */
  autoFocus?: boolean;
  onClick?: () => void;
}

export function YellowKey({ label, icon = 'play', autoFocus, onClick }: YellowKeyProps) {
  const own = {
    type: 'button' as const,
    className: styles.key,
    'data-stub': 'YellowKey',
    autoFocus,
    onClick,
  };
  return (
    <button {...own}>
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
