// A reminder or work set for later (MissionInfoNode): ON/OFF, its time on the location line, the last run; the failed last run as a red band, the next run as the TimerNode band, the instruction and what it uses.
import { Trans, useTranslation } from 'react-i18next';
import type { Timed } from '../../domain/timed';
import { Btn, KV, SecHead, Switch } from '../../ui';
import { Clock, Pin, Warn } from './Glyphs';
import { dayText, spanText, timedError, timeText, toolLabel, type Choice } from './timed';
import page from './Page.module.css';
import styles from './Detail.module.css';

interface ScheduleDetailProps {
  s: Timed;
  now: number;
  /** Undefined while still reading; null when the read failed. */
  scopes: ReadonlyArray<Choice & { expires: number | null }> | null | undefined;
  /** Reads the scopes again. */
  convTitle: (id: string) => string | null;
  /** Resolves with null when the write failed. */
  onToggle: (on: boolean) => Promise<unknown>;
  onEdit: () => void;
  onOpenJob: (taskId: string) => void;
  onGoChat: (id: string) => void;
  /** How the last run's job stands, in words, while it is in the task list. */
  lastStatus: string | undefined;
}

const SCOPE_ERR = new Set(['scope_expired', 'scope_revoked', 'unknown_scope', 'scope_changed']);

export function ScheduleDetail({ s, now, scopes, convTitle, onToggle, onEdit, onOpenJob, onGoChat, lastStatus }: ScheduleDetailProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const scope = s.scope_id ? scopes?.find((x) => x.id === s.scope_id) : null;
  const unread = !!s.scope_id && scopes === null;
  const event = s.event?.kind === 'session_done' ? s.event : null;
  const next = s.at !== null ? s.at * 1000 : null;
  const trigger = timeText(s) ?? (next !== null ? dayText(next, now) : '');
  const expires = scope?.expires != null ? new Date(scope.expires) : null;
  return (
    <>
      <div className={styles.head}>
        <div className={styles.trow}>
          <h2 title={s.text}>{s.text}</h2>
          <Switch size="sm" label={t('schedule.toggle', { title: s.text })} checked={s.state === 'on'} onChange={onToggle} />
        </div>
        <div className={styles.where}>
          <Pin />
          <span title={trigger}>{trigger}</span>
          <span className={styles.when}>
            {s.last_run_at != null ? (
              <>
                <Trans t={t} i18nKey="schedule.last" values={{ when: dayText(s.last_run_at * 1000, now) }} components={{ b: <b /> }} />
                {lastStatus && ` │ ${lastStatus}`}
                {s.last_job_id && (
                  <>
                    {' │ '}
                    <Btn size="sm" variant="text" onClick={() => onOpenJob(s.last_job_id!)}>
                      {t('schedule.openJob')}
                    </Btn>
                  </>
                )}
              </>
            ) : (
              s.does === 'work' && t('schedule.neverRun')
            )}
          </span>
        </div>
      </div>
      <div className={styles.scroll}>
        {s.last_error && (
          <div className={page.tipsR} role="status">
            <Warn />
            <span>
              <b>{t('schedule.lastFailed')}</b>
              <small>{timedError(s.last_error) ?? t('schedule.lastFailedNote')}</small>
            </span>
            {SCOPE_ERR.has(s.last_error) && (
              <Btn size="sm" variant="ghost" onClick={onEdit}>
                {t('schedule.repick')}
              </Btn>
            )}
          </div>
        )}
        {s.state === 'on' && (
          <div className={styles.timer}>
            <Clock size={22} />
            <span>
              {next !== null ? (
                <Trans t={t} i18nKey="schedule.next" values={{ when: dayText(next, now) }} components={{ b: <b /> }} />
              ) : event ? (
                event.project ? t('editor.next.sessionIn', { tool: toolLabel(event.agent), project: event.project }) : t('editor.next.session', { tool: toolLabel(event.agent) })
              ) : (
                trigger
              )}
            </span>
            {next !== null && (
              <span className={styles.r}>
                <Trans t={t} i18nKey="schedule.left" values={{ left: spanText(next - now) }} components={{ b: <b className="num" /> }} />
              </span>
            )}
          </div>
        )}
        {s.does === 'work' && (
          <>
            <p className={styles.desc}>{s.instruction}</p>
            <SecHead title={t('schedule.config')} />
            <KV
              items={[
                {
                  key: t('editor.scope'),
                  value: (
                    <>
                      {unread ? t('editor.unread') : s.scope_id ? (scope?.label ?? (scopes ? t('schedule.scopeGone') : '—')) : t('editor.noScope')}
                      {!unread && expires && <span className="num"> │ {t('schedule.expires', { month: expires.getMonth() + 1, day: expires.getDate() })}</span>}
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
          </>
        )}
      </div>
    </>
  );
}
