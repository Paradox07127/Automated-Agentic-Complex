import { useTranslation } from 'react-i18next';
import '../../i18n';
import { Icon, type IconName } from '../Icon';
import { placeAt, type Box } from './WatchKey';
import styles from './CloseKey.module.css';

/** 圆形关闭键 */
export interface CloseKeyProps {
  box: Box;
  label?: string;
  onClick?: () => void;
  icon?: IconName;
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
