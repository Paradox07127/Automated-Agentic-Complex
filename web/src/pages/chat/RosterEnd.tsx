import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { Btn, Icon, PageEmpty } from '../../ui';

/** The end state with no character to show topics of, and the way out: import one. */
export function RosterEnd() {
  const { t } = useTranslation('chat');
  return (
    <PageEmpty mark={<Icon name="user" />} title={t('roster.empty')} desc={t('roster.emptyDesc')}>
      <Btn variant="primary" onClick={() => navigate({ page: 'character', pane: 'manage' })}>{t('roster.import')}</Btn>
    </PageEmpty>
  );
}
