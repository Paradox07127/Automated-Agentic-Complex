import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar } from '../../ui';

/** The end state with no character to show topics of: why, and the ways out (read again, import one). */
export function RosterEnd({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  const { t } = useTranslation(['chat', 'common']);
  const toImport = () => navigate({ page: 'character', pane: 'manage' });
  if (failed) return <ErrBar message={t('roster.failed')} onRetry={onRetry} extra={<Btn size="sm" variant="ghost" onClick={toImport}>{t('roster.import')}</Btn>} />;
  return (
    <Empty
      icon="send"
      title={t('roster.empty')}
      desc={t('roster.emptyDesc')}
      action={
        <>
          <Btn variant="primary" onClick={toImport}>{t('roster.import')}</Btn>
          <Btn variant="ghost" icon="refresh" onClick={onRetry}>{t('common:actions.retry')}</Btn>
        </>
      }
    />
  );
}
