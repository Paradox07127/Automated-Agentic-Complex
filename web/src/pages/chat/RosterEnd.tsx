import { useTranslation } from 'react-i18next';
import { navigate } from '../../shell/nav';
import { Btn, Empty, ErrBar } from '../../ui';

/** The end state with no character to show topics of: why, and the ways out (read again, import one). `detail`: what the
 *  shell sent with a failed read. */
export function RosterEnd({ failed, detail, onRetry }: { failed: boolean; detail: string | null; onRetry: () => void }) {
  const { t } = useTranslation(['chat', 'common', 'appMain']);
  const toImport = () => navigate({ page: 'character', pane: 'manage' });
  // Only the shell's own sentence is shown: under the same code it also sends error codes, op names and raw exceptions.
  const reason = detail === t('appMain:shared.noLibraryDir') ? detail : t('roster.noAnswer');
  if (failed) return <ErrBar message={t('roster.failed', { reason })} onRetry={onRetry} extra={<Btn size="sm" variant="ghost" onClick={toImport}>{t('roster.import')}</Btn>} />;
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
