import { useTranslation } from 'react-i18next';
import { Btn } from '../ui';
import { navigate } from './nav';
import styles from './Placeholder.module.css';

export function NotFound() {
  const { t } = useTranslation('shell');
  return (
    <section className={styles.root} data-page-fault="missing">
      <h1 className={styles.title}>{t('notFound.title')}</h1>
      <Btn variant="secondary" onClick={() => navigate({ page: 'home' })}>
        {t('notFound.home')}
      </Btn>
    </section>
  );
}
