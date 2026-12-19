import { useTranslation } from 'react-i18next';
import '../../i18n';
import styles from './CrossKey.module.css';

/** 细线 ✕ 关闭键（深色标题带右端）：20×20，两道浅灰斜线，没有底盘。 */
export interface CrossKeyProps {
  /** 读屏名称和悬停提示，默认「关闭」 */
  label?: string;
  onClick: () => void;
}

export function CrossKey({ label, onClick }: CrossKeyProps) {
  const { t } = useTranslation('common');
  const name = label ?? t('actions.close');
  return (
    <span className={styles.x} data-stub="CrossKey">
      <button type="button" aria-label={name} title={name} onClick={onClick} />
    </span>
  );
}
