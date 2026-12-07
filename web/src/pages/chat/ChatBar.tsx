import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { ActiveRun } from '../../domain';
import { RunRing } from '../../charts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { Btn } from '../../ui';
import styles from './Chat.module.css';

export interface ChatBarProps {
  /** The character tabs, in the header after the title. */
  tabs: ReactNode;
  /** Show the run state and 停止: a topic is open. */
  status: boolean;
  /** agentd is busy with another conversation's run or line. */
  elsewhere: boolean;
  run: ActiveRun | null;
  canStop: boolean;
  doneSteps: number;
  totalSteps: number;
  onStop: () => void;
  /** 停止朗读 beside 停止: absent while she is not speaking. */
  onStopSpeech?: () => void;
}

/** The page header: character tabs, and at the right the run state, then 停止 (and 停止朗读 while she speaks). */
export function ChatBar({ tabs, status, elsewhere, run, canStop, doneSteps, totalSteps, onStop, onStopSpeech }: ChatBarProps) {
  const { t } = useTranslation(['chat', 'common']);
  const cur = Math.min(totalSteps, doneSteps + 1);
  const right = status ? (
    <span className={styles.run}>
      <RunRing state={run?.state ?? (canStop ? 'running' : 'idle')} phase={run?.phase ?? undefined} />
      {canStop ? (
        <span>
          {t('common:status.working')}
          {totalSteps > 0 && (
            <span data-fold="1">
              <Trans t={t} i18nKey="bar.step" values={{ cur, total: totalSteps }} components={{ cur: <b className="num" />, total: <small className="num" /> }} />
            </span>
          )}
        </span>
      ) : (
        <span className={styles.idle}>{elsewhere ? t('bar.elsewhere') : t('common:status.idle')}</span>
      )}
    </span>
  ) : undefined;
  // The bar's action slot never cuts: the readout before it drops its steps, then folds away, in a narrow window.
  const action = status ? (
    <span className={styles.head}>
      {onStopSpeech && (
        <Btn size="sm" variant="ghost" icon="stop" onClick={onStopSpeech}>
          {t('bar.stopSpeech')}
        </Btn>
      )}
      <Btn size="sm" variant="ghost" icon="stop" disabled={!canStop} disabledReason={t('bar.noRun')} onClick={onStop}>
        {t('common:actions.stop')}
      </Btn>
    </span>
  ) : undefined;
  return <PageHeaderSlot tabs={tabs} right={right} action={action} />;
}
