// One schedule (MissionInfoNode): ON/OFF, the trigger on the location line, the last run; her proposal as a paper, the
// failed last run as a red band, the next run as the TimerNode band, the instruction and what it uses.
import { Trans, useTranslation } from 'react-i18next';
import type { Schedule } from '../../domain/schedules';
import { Btn, Pill, SecHead, Switch } from '../../ui';
import { MicroLabel } from '../../ui/game';
import { Clock, Pin, Warn } from './Glyphs';
import { dayText, scheduleError, spanText, triggerText, type Choice } from './schedules';
import page from './Page.module.css';
import paper from './Paper.module.css';
import styles from './Detail.module.css';

export interface ScheduleDetailProps {
  s: Schedule;
  now: number;
  /** Undefined while still reading; null when the read failed. */
  scopes: ReadonlyArray<Choice & { expires: number }> | null | undefined;
  /** Reads the scopes again. */
  onRetry: () => void;
  convTitle: (id: string) => string | null;
  onToggle: (on: boolean) => void;
  onEdit: () => void;
  onDecline: () => void;
  onOpenJob: (taskId: string) => void;
  onGoChat: (id: string) => void;
}

const SCOPE_ERR = new Set(['scope_expired', 'scope_revoked', 'unknown_scope', 'scope_changed']);

export function ScheduleDetail({ s, now, scopes, onRetry, convTitle, onToggle, onEdit, onDecline, onOpenJob, onGoChat }: ScheduleDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const proposal = s.created_from === 'agent_proposal' && s.accepted_at == null;
  const scope = s.scope_id ? scopes?.find((x) => x.id === s.scope_id) : null;
  const unread = !!s.scope_id && scopes === null;
  const tr = s.trigger;
  const tool = tr.kind === 'session_done' ? (tr.target === 'codex' ? 'Codex' : tr.target === 'claude' ? 'Claude Code' : t('form.agentTool')) : '';
  const expires = scope ? new Date(scope.expires) : null;
  return (
    <>
      <div className={styles.head}>
        <div className={styles.kind}>
          <i aria-hidden="true" />
          <MicroLabel>{`Schedule / ${s.schedule_id.slice(-6)}`}</MicroLabel>
        </div>
        <div className={styles.trow}>
          <h2 title={s.title}>{s.title}</h2>
          {proposal ? (
            <Pill size="lg">
              <span aria-hidden="true">□</span>
              {t('common:status.disabled')}
            </Pill>
          ) : (
            <Switch size="compact" label={t('schedule.toggle', { title: s.title })} checked={s.enabled} onChange={onToggle} />
          )}
        </div>
        <div className={styles.where}>
          <Pin />
          <span title={s.created_from === 'agent_proposal' ? t('schedule.proposed', { trigger: triggerText(tr) }) : triggerText(tr)}>{s.created_from === 'agent_proposal' ? t('schedule.proposed', { trigger: triggerText(tr) }) : triggerText(tr)}</span>
        </div>
        <div className={styles.meta}>
          {s.last_run_at != null ? (
            <span>
              <Trans t={t} i18nKey="schedule.last" values={{ when: dayText(s.last_run_at, now) }} components={{ b: <b /> }} />
              {s.last_job_id && (
                <>
                  {' │ '}
                  <Btn size="sm" variant="text" onClick={() => onOpenJob(`job:${s.last_job_id}`)}>
                    {t('schedule.openJob')}
                  </Btn>
                </>
              )}
            </span>
          ) : (
            <span>{t('schedule.neverRun')}</span>
          )}
        </div>
        <div className={styles.sep} />
      </div>
      <div className={styles.scroll}>
        {proposal && (
          <div className={paper.paper} data-depth="" data-theme="light">
            <p>{scope ? t('schedule.proposal.bodyScope', { scope: scope.label }) : t('schedule.proposal.body')}</p>
            <div className={paper.btns}>
              <Btn size="sm" variant="primary" onClick={() => onToggle(true)}>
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
        <div className={styles.kv}>
          <div>
            <span>{t('editor.scope')}</span>
            <b className="num">{unread ? t('editor.unread') : s.scope_id ? (scope?.label ?? (scopes ? t('schedule.scopeGone') : '—')) : t('editor.noScope')}</b>
            <em className="num">
              {unread ? (
                <Btn size="sm" variant="text" onClick={onRetry}>
                  {t('common:actions.retry')}
                </Btn>
              ) : expires ? (
                t('schedule.expires', { month: expires.getMonth() + 1, day: expires.getDate() })
              ) : (
                ''
              )}
            </em>
          </div>
          <div>
            <span>{t('editor.conv')}</span>
            <b>{s.conversation_id ? t('schedule.conv', { title: convTitle(s.conversation_id) ?? t('common:nav.chat') }) : t('editor.noConv')}</b>
            <em>
              {s.conversation_id && (
                <Btn size="sm" variant="text" onClick={() => onGoChat(s.conversation_id!)}>
                  {t('common:actions.open')}
                </Btn>
              )}
            </em>
          </div>
        </div>
      </div>
    </>
  );
}
