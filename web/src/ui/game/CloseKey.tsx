import { useTranslation } from 'react-i18next';
import '../../i18n';
import { Icon, type IconName } from '../Icon';
import { placeAt, type Box } from './WatchKey';
import styles from './CloseKey.module.css';

/** 圆形关闭键：深底白圈里一枚白圆、深色 ✕，带按钮阴影；按下沉到影子上。 */
export interface CloseKeyProps {
  /** 在舞台上的位置和大小 */
  box: Box;
  /** 读屏名称和悬停提示，默认「关闭窗口」 */
  label?: string;
  /** 默认关掉当前窗口 */
  onClick?: () => void;
  /** 默认 ✕ */
  icon?: IconName;
  /** 红色斜纹方板、白色图标，用于退出 */
  danger?: boolean;
}

export function CloseKey({ box, label: given, onClick = () => window.close(), icon = 'close', danger = false }: CloseKeyProps) {
  const { t } = useTranslation('game');
  const label = given ?? t('closeKey.label');
  return (
    <span className={styles.closeNode} {...placeAt(box)} data-stub="CloseKey">
      <button type="button" className={styles.close} aria-label={label} title={label} data-icon={icon} data-danger={danger || undefined} onClick={onClick}>
        <Icon name={icon} size={14} />
      </button>
    </span>
  );
}
