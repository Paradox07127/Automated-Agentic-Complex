// One schedule (MissionInfoNode): ON/OFF, the trigger on the location line, the last run; her proposal as a paper, the
// failed last run as a red band, the next run as the TimerNode band, the instruction and what it uses.
import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { Schedule } from '../../domain/schedules';
import type { TaskStatus } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { Btn, KV, Pill, SecHead, Switch } from '../../ui';
import { Clock, Pin, Warn } from './Glyphs';
import { dayText, scheduleError, spanText, toolLabel, triggerText, type Choice } from './schedules';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

interface ScheduleDetailProps {
  s: Schedule;
  now: number;
  /** Undefined while still reading; null when the read failed. */
  scopes: ReadonlyArray<Choice & { expires: number | null }> | null | undefined;
  /** Reads the scopes again. */
  onRetry: () => void;
  convTitle: (id: string) => string | null;
  /** Resolves with null when the write failed. */
  onToggle: (on: boolean) => Promise<unknown>;
  onEdit: () => void;
  onDecline: () => void;
  onOpenJob: (taskId: string) => void;
  onGoChat: (id: string) => void;
  /** How the last run's job stands, while it is in the task list. */
  lastStatus?: TaskStatus | null;
}

const SCOPE_ERR = new Set(['scope_expired', 'scope_revoked', 'unknown_scope', 'scope_changed']);

export function ScheduleDetail({ s, now, scopes, onRetry, convTitle, onToggle, onEdit, onDecline, onOpenJob, onGoChat, lastStatus }: ScheduleDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const proposal = s.created_from === 'agent_proposal' && s.accepted_at == null;
  const scope = s.scope_id ? scopes?.find((x) => x.id === s.scope_id) : null;
  const unread = !!s.scope_id && scopes === null;
  const tr = s.trigger;
  const tool = tr.kind === 'session_done' ? toolLabel(tr.target) : '';
  const expires = scope?.expires != null ? new Date(scope.expires) : null;
  // Stays busy after a write that went through: the paper goes once the schedules are read again.
  const [enabling, setEnabling] = useState(false);
  const enable = async () => {
    setEnabling(true);
    if ((await onToggle(true)) === null) setEnabling(false);
  };
  return (
    <>
      <div className={styles.head}>
        <div className={styles.trow}>
          <h2 title={s.title}>{s.title}</h2>
          {proposal ? (
            <Pill size="lg">
              <span aria-hidden="true">□</span>
              {t('common:status.disabled')}
            </Pill>
          ) : (
            <Switch size="sm" label={t('schedule.toggle', { title: s.title })} checked={s.enabled} onChange={onToggle} />
          )}
        </div>
        <div className={styles.where}>
          <Pin />
          <span title={s.created_from === 'agent_proposal' ? t('schedule.proposed', { trigger: triggerText(tr) }) : triggerText(tr)}>{s.created_from === 'agent_proposal' ? t('schedule.proposed', { trigger: triggerText(tr) }) : triggerText(tr)}</span>
          <span className={styles.when}>
            {s.last_run_at != null ? (
              <>
                <Trans t={t} i18nKey="schedule.last" values={{ when: dayText(s.last_run_at, now) }} components={{ b: <b /> }} />
                {lastStatus && ` │ ${stateVisual(lastStatus).label}`}
                {s.last_job_id && (
                  <>
                    {' │ '}
                    <Btn size="sm" variant="text" onClick={() => onOpenJob(`job:${s.last_job_id}`)}>
                      {t('schedule.openJob')}
                    </Btn>
                  </>
                )}
              </>
            ) : (
              t('schedule.neverRun')
            )}
          </span>
        </div>
      </div>
      <div className={styles.scroll}>
        {proposal && (
          <div className={paper.paper} data-depth="" data-theme="light">
            <p>{scope ? t('schedule.proposal.bodyScope', { scope: scope.label }) : t('schedule.proposal.body')}</p>
            <div className={paper.btns}>
              <Btn size="sm" variant="primary" loading={enabling} onClick={() => void enable()}>
                {t('schedule.proposal.enable')}
              </Btn>
              <Btn size="sm" variant="secondary" onClick={onDecline}>
                {t('common:actions.delete')}
              </Btn>
              <span className={paper.sp} />
              <Btn size="sm" variant="text" onClick={onEdit}>
                {t('schedule.proposal.editFirst')}
              </Btn>
            </div>
          </div>
        )}
        {s.last_error && (
          <div className={page.tipsR} role="status">
            <Warn />
            <span>
              <b>{t('schedule.lastFailed')}</b>
              <small>{scheduleError(s.last_error) ?? t('schedule.lastFailedNote')}</small>
            </span>
            {SCOPE_ERR.has(s.last_error) && (
              <Btn size="sm" variant="ghost" onClick={onEdit}>
                {t('schedule.repick')}
              </Btn>
            )}
          </div>
        )}
        {s.enabled && (
          <div className={styles.timer}>
            <Clock size={22} />
            <span>
              {s.next_run_at != null ? (
                <Trans t={t} i18nKey="schedule.next" values={{ when: dayText(s.next_run_at, now) }} components={{ b: <b /> }} />
              ) : tr.kind === 'session_done' ? (
                tr.project ? t('editor.next.sessionIn', { tool, project: tr.project }) : t('editor.next.session', { tool })
              ) : (
                t('schedule.nextNone')
              )}
            </span>
            {s.next_run_at != null && (
              <span className={styles.r}>
                <Trans t={t} i18nKey="schedule.left" values={{ left: spanText(s.next_run_at - now) }} components={{ b: <b className="num" /> }} />
              </span>
            )}
          </div>
        )}
        <p className={styles.desc}>{s.instruction}</p>
        <SecHead title={t('schedule.config')} />
        <KV
          look="row"
          items={[
            {
              key: t('editor.scope'),
              value: (
                <>
                  {unread ? t('editor.unread') : s.scope_id ? (scope?.label ?? (scopes ? t('schedule.scopeGone') : '—')) : t('editor.noScope')}
                  {unread ? (
                    <Btn size="sm" variant="text" onClick={onRetry}>
                      {t('common:actions.retry')}
                    </Btn>
                  ) : (
                    expires && <span className="num"> │ {t('schedule.expires', { month: expires.getMonth() + 1, day: expires.getDate() })}</span>
                  )}
                </>
              ),
            },
            {
              key: t('editor.conv'),
              value: (
                <>
                  {s.conversation_id ? t('schedule.conv', { title: convTitle(s.conversation_id) ?? t('common:nav.chat') }) : t('editor.noConv')}
                  {s.conversation_id && (
                    <Btn size="sm" variant="text" onClick={() => onGoChat(s.conversation_id!)}>
                      {t('common:actions.open')}
                    </Btn>
                  )}
                </>
              ),
            },
          ]}
        />
      </div>
    </>
  );
}
