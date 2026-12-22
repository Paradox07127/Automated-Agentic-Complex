import { useTranslation } from 'react-i18next';
import type { RuntimeProcess } from '../../bridge/runtimeSnapshot';
import { TasksLoadError } from '../../data/tasksBase';
import { useDevMode } from '../../shell/devMode';
import { navigate } from '../../shell/nav';
import { Btn, ErrBar, InfoTip } from '../../ui';
import styles from './Chat.module.css';

/** `agentd`: the shell's agentd process while it is in backoff or failed, else null. */
export function ChatReadBanner({ errors, disconnected, agentd, readAt, onRetry }: { errors: Array<Error | null>; disconnected: boolean; agentd: RuntimeProcess | null; readAt: number; onRetry: () => void }) {
  const { t } = useTranslation('chat');
  const dev = useDevMode();
  const failure = errors.find((e): e is Error => e != null);
  const load = failure instanceof TasksLoadError ? failure : null;
  // The shell starts a crash-looping agentd again by itself, after a pause it does not report.
  const message = agentd?.backoff != null ? t('readBanner.restarting', { seconds: agentd.backoff }) : agentd?.code === 'crash_loop' ? t('readBanner.restartingLater') : t('readBanner.disconnected');
  if (agentd || disconnected || load?.kind === 'disconnected') return (
    <div className={styles.banner}>
      <ErrBar message={message} staleAt={readAt || undefined} onRetry={onRetry}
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
