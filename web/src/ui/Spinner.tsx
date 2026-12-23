import { useTranslation } from 'react-i18next';
import styles from './Spinner.module.css';

export interface SpinnerProps {
  label?: string;
}

export function Spinner({ label }: SpinnerProps) {
  const { t } = useTranslation('ui');
  return <span role="progressbar" aria-label={label ?? t('loading')} aria-busy="true" className={styles.spin} data-stub="Spinner" />;
}
