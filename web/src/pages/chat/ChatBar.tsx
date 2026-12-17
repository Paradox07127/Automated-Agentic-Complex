import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { stateVisual, type ActiveRun } from '../../domain';
import { RunRing } from '../../charts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate } from '../../shell/nav';
import { Btn } from '../../ui';
import styles from './Chat.module.css';

export interface ChatBarProps {
  /** The character tabs, in the header after the title. */
  tabs: ReactNode;
  /** A topic is open: the run state and 停止 may show. */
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

/** The page header: character tabs, and at the right the run state with 停止 while something runs here, or why she can't take a line while she works in another chat; 停止朗读 while she speaks; 声线 opens her voice. */
export function ChatBar({ tabs, status, elsewhere, run, canStop, doneSteps, totalSteps, onStop, onStopSpeech }: ChatBarProps) {
  const { t } = useTranslation(['chat', 'common']);
  const cur = Math.min(totalSteps, doneSteps + 1);
  const stoppable = status && canStop;
  const right = stoppable ? (
    <span className={styles.run}>
      {stateVisual(run?.state ?? 'running').tone === 'running' ? <i className={styles.spin} aria-hidden="true" /> : <RunRing state={run?.state ?? 'running'} phase={run?.phase ?? undefined} />}
      <span>
        {t('common:status.working')}
        {totalSteps > 0 && (
          <span data-fold="1">
            <Trans t={t} i18nKey="bar.step" values={{ cur, total: totalSteps }} components={{ cur: <b className="num" />, total: <small className="num" /> }} />
          </span>
        )}
      </span>
    </span>
  ) : status && elsewhere ? (
    <span className={styles.run}>
      <RunRing state={run?.state ?? 'idle'} phase={run?.phase ?? undefined} />
      <span className={styles.idle}>{t('bar.elsewhere')}</span>
    </span>
  ) : undefined;
  // The bar's action slot never cuts: the readout before it drops its steps, then folds away, in a narrow window.
  const action = (
    <span className={styles.head}>
      {status && onStopSpeech && (
        <Btn size="sm" variant="ghost" onClick={onStopSpeech}>
          {t('bar.stopSpeech')}
        </Btn>
      )}
      {stoppable && (
        <Btn size="sm" variant="ghost" onClick={onStop}>
          {t('common:actions.stop')}
        </Btn>
      )}
      <Btn size="sm" variant="ghost" onClick={() => navigate({ page: 'character', pane: 'voice' })}>
        {t('common:nav.voiceStyle')}
      </Btn>
    </span>
  );
  return <PageHeaderSlot tabs={tabs} right={right} action={action} />;
}
