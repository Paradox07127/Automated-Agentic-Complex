import { useTranslation } from 'react-i18next';
import styles from './DevMark.module.css';

export function DevMark() {
  const { t } = useTranslation('ui');
  return (
    <span className={styles.dev} data-stub="DevMark" role="img" aria-label={t('devMark.label')}>
      DEV
    </span>
  );
}
