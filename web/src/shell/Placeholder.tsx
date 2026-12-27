import { useTranslation } from 'react-i18next';
import { Btn, Icon, PageEmpty } from '../ui';
import { PageHeaderSlot } from './headerSlot';
import { navigate } from './nav';
import styles from './Placeholder.module.css';

export function NotFound() {
  const { t } = useTranslation('shell');
  const title = t('notFound.title');
  return (
    <section className={styles.root} data-page-fault="missing">
      <PageHeaderSlot title={[title]} />
      <PageEmpty mark={<Icon name="search" />} title={title}>
        <Btn variant="ghost" onClick={() => navigate({ page: 'home' })}>
          {t('notFound.home')}
        </Btn>
      </PageEmpty>
    </section>
  );
}
