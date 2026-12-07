import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../../domain';
import { Btn, SecHead } from '../../ui';
import { Fold } from '../../ui/Fold';
import { FileImpact } from './FileImpact';
import { RunWaterfall } from './RunWaterfall';
import type { TaskDetailProps } from './TaskDetail';
import { ToolDist } from './ToolDist';
import styles from './TaskSections.module.css';

/** Detail body under the delivery box: 01 steps, 02 tools, 03 files, session log, meta rows. */
export function TaskSections({ task, now, deliveries = [], steps = [], tools = [], files = [], stepsStatus = 'ok', sessionId = null, toolFocus = null, stoppedAt = null, onAction }: TaskDetailProps) {
  const { t } = useTranslation('features');
  const [tool, setTool] = useState<string | null>(toolFocus);
  const [gen, setGen] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const queued = task.status === 'queued';
  const waterfall = task.source === 'role' || queued;
  const codeLive = task.source === 'code' && task.status === 'running' && stoppedAt == null;
  return (
    <>
      {waterfall && (
        <section className={styles.sec}>
          <Fold variant="head" label={t('task.sections.steps')} count={task.steps.length || undefined} defaultOpen head={{ no: '01' }}>
            <RunWaterfall
              steps={steps}
              tools={tools}
              deliveries={deliveries}
              now={now}
              status={stepsStatus}
              queued={queued}
              highlightTool={tool}
              generation={gen}
              onGeneration={setGen}
              onRetry={() => onAction?.({ kind: 'retry_steps' })}
            />
          </Fold>
        </section>
      )}
      {waterfall && !queued && (
        <section className={styles.sec}>
          <Fold variant="head" label={t('task.sections.tools')} count={tools.length} defaultOpen={toolFocus != null} head={{ no: '02' }}>
            <ToolDist tools={tools} now={now} selected={tool} onPick={setTool} />
          </Fold>
        </section>
      )}
      {task.source === 'role' && !queued && (
        <section className={styles.sec}>
          <SecHead no="03" title={t('task.sections.files')} count={files.length} right={<span className={styles.cap}>{t('task.sections.filesCap')}</span>} />
          <FileImpact files={files} status={stepsStatus} onOpen={(path) => onAction?.({ kind: 'open_artifact', path })} />
        </section>
      )}
      {codeLive && (
        <section className={styles.sec}>
          <SecHead no="01" title={t('task.sections.sessionControl')} right={<span className={styles.cap}>{task.agent} │ {t('task.sections.liveInTerminal')}</span>} />
          <div className={styles.send}>
            <input className={styles.input} placeholder={t('task.sections.sendPlaceholder')} value={msg} onChange={(e) => setMsg(e.target.value)} aria-label={t('task.sections.sendLabel')} />
            <Btn
              variant="ghost"
              disabled={msg.trim() === ''}
              disabledReason={t('task.sections.sendEmpty')}
              onClick={() => {
                onAction?.({ kind: 'send_session', text: msg.trim() });
                setMsg('');
              }}
            >
              {t('task.sections.send')}
            </Btn>
            <Btn variant="ghost" icon="stop" onClick={() => onAction?.({ kind: 'stop' })}>
              {t('task.stop.action')}
            </Btn>
            <Btn variant="text" icon="ext" disabled={!sessionId} disabledReason={t('task.noSession')} onClick={() => sessionId && onAction?.({ kind: 'jump_terminal', sessionId })}>
              {t('task.jumpTerminal')}
            </Btn>
          </div>
        </section>
      )}
      <dl className={styles.dl}>
        {task.cwd && (
          <>
            <dt>{t('task.sections.dir')}</dt>
            <dd className={styles.mono}>{task.cwd}</dd>
          </>
        )}
        {task.run_count > 0 && task.source !== 'ext' && (
          <>
            <dt>{t('task.sections.runs')}</dt>
            <dd>
              <Trans t={t} i18nKey="task.sections.runCount" count={task.run_count} components={{ num: <span className="num" /> }} />{' '}
              <Btn size="sm" variant="text" icon="ext" onClick={() => onAction?.({ kind: 'open_timeline' })}>
                {t('task.sections.viewTurns')}
              </Btn>
            </dd>
          </>
        )}
        {queued && (
          <>
            <dt>{t('task.sections.queued')}</dt>
            <dd>{t('task.sections.queuedNote')}</dd>
          </>
        )}
        {task.status === 'interrupted' && (
          <>
            <dt>{t('task.sections.interrupted')}</dt>
            <dd>
              {t('task.sections.interruptedNote', { time: task.ended_at != null ? formatClock(task.ended_at) : '—' })}
            </dd>
          </>
        )}
      </dl>
    </>
  );
}
