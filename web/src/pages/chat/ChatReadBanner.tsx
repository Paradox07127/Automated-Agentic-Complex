import { useTranslation } from 'react-i18next';
import { TasksLoadError } from '../../data/tasksBase';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { Btn, ErrBar, InfoTip } from '../../ui';
import styles from './Chat.module.css';

export function ChatReadBanner({ errors, disconnected, readAt, onRetry }: { errors: Array<Error | null>; disconnected: boolean; readAt: number; onRetry: () => void }) {
  const { t } = useTranslation('chat');
  const dev = useDevMode();
  const failure = errors.find((e): e is Error => e != null);
  const load = failure instanceof TasksLoadError ? failure : null;
  if (disconnected || load?.kind === 'disconnected') return (
    <div className={styles.banner}>
      <ErrBar message={t('readBanner.disconnected')} staleAt={readAt || undefined} onRetry={onRetry}
        extra={dev ? <Btn variant="text" size="sm" onClick={() => navigate({ page: 'diag', item: 'agentd', focus: 'proc-agentd' })}>{t('readBanner.openDiag')}</Btn> : undefined} />
    </div>
  );
  if (!failure) return null;
  return (
    <div className={styles.banner}>
      <ErrBar message={load?.message ?? t('readBanner.readFailed')} staleAt={readAt} onRetry={onRetry} extra={dev && load?.code ? <InfoTip label={t('readBanner.errorCode')}>{t('readBanner.errorCodeValue', { code: load.code })}</InfoTip> : undefined} />
    </div>
  );
}
