// 每日简报 › 总览：今日一句、6 项读数（和近 7 天比在 ⓘ 里），左栏待处理（今天）、做完了和聊了什么，右栏在做（今天）、提醒和前一天的观察日报（关着时换成她这一天的一句）。
// 做完了、聊了什么、观察日报和已提醒的提醒是折叠段，默认收起；有出错时自动打开。
// 读数点开它数的那些：出错是这一天的出错列表，其余去各自的页面或页签。
import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { dayKey, formatClock } from '../../domain';
import { toCanonical } from '../../domain/ids';
import { secToMs } from '../../domain/units';
import type { WireBriefError } from '../../domain/wire';
import type { Task } from '../../domain/work';
import i18next from '../../i18n';
import { Btn, Empty, Fold, InfoTip, Region, Row, SecHead, Sheet } from '../../ui';
import { useDevMode } from '../../shell/devMode';
import { BriefsSec } from '../observe/BriefsSec';
import { useBriefs } from '../observe/useBriefs';
import { ITEMS, readouts, unitOf, type BriefItemId } from './briefDay';
import type { BriefTabProps } from './briefTabs';
import type { Reminder } from './load';
import type { DayConv } from './loadBrief';
import type { Go, NavTarget } from './nav';
import s from './OverviewTab.module.css';
import type { DayLine } from './today';

export interface OverviewTabProps extends BriefTabProps {
  isToday: boolean;
  /** 今日一句; undefined while it is read, null when the day has none. */
  line: DayLine | null | undefined;
  /** 待处理, drawn only today with Agent 内核 or 智能体会话 on. */
  pending: ReactNode;
  /** 在做, drawn only today; false with its plug-ins off. */
  running: ReactNode;
  /** Tasks finished or failed that day, newest first; undefined while read. */
  done: Array<{ task: Task; failed: boolean }> | undefined;
  /** Conversations touched that day; null when they could not be read, undefined while read. */
  convs: DayConv[] | null | undefined;
  /** Today's reminders, shown only today; null when `/agent/snapshot` could not be read, undefined while read. */
  reminders: Reminder[] | null | undefined;
  onTask: (id: string) => void;
  goPage: Go;
}

/** A readout in its item's unit: min as h/m, sec as m, usd as $. */
function amount(id: BriefItemId, v: number): ReactNode {
  const meta = ITEMS[id];
  const unit = unitOf(id, v);
  if (meta.kind === 'min') {
    const h = Math.floor(v / 60);
    const m = Math.round(v % 60);
    return h ? <>{h}<small>h</small>{String(m).padStart(2, '0')}<small>m</small></> : <>{m}<small>m</small></>;
  }
  if (meta.kind === 'sec') return <>{Math.round(v / 60)}<small>m</small></>;
  if (meta.kind === 'usd') return <><small>$</small>{v.toFixed(2)}</>;
  return <>{+v.toFixed(1)}{unit && <small>{unit}</small>}</>;
}

/** The same amount as plain text, for the ⓘ. */
function amountText(id: BriefItemId, v: number): string {
  const meta = ITEMS[id];
  const unit = unitOf(id, v);
  if (meta.kind === 'min') {
    const h = Math.floor(v / 60);
    const m = Math.round(v % 60);
    return h ? i18next.t('overview:ov.hm', { h, m: String(m).padStart(2, '0') }) : i18next.t('overview:ov.m', { m });
  }
  if (meta.kind === 'sec') return i18next.t('overview:ov.m', { m: Math.round(v / 60) });
  if (meta.kind === 'usd') return `$${v.toFixed(2)}`;
  return `${+v.toFixed(1)}${unit ? ` ${unit}` : ''}`;
}

function Panel({ title, count, right, nav, children }: { title: string; count?: number | undefined; right?: ReactNode; nav?: string; children: ReactNode }) {
  return (
    <section className={s.pn} aria-label={title} data-nav-target={nav}>
      <SecHead title={title} count={count} right={right} />
      {children}
    </section>
  );
}

/** The daily observation brief of the day before `date`, folded to its three counts: open, the counts and first detail; 看全文 opens the list. */
function ObsBrief({ date }: { date: string }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const b = useBriefs();
  const [open, setOpen] = useState(false);
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const want = dayKey(new Date(y, m - 1, d - 1).getTime());
  const r = b.reports.find((x) => x.period === 'daily' && x.date === want && x.state === 'completed');
  return (
    <div className={s.pn}>
      <Fold
        id="obs"
        variant="head"
        label={t('obs.label')}
        summary={r ? t('obs.summary', { details: r.observed_details.length, problems: r.recurring_problems.length, steps: r.next_steps.length }) : undefined}
        autoOpen={b.list.isError}
        right={<Btn size="sm" variant="text" onClick={() => setOpen(true)}>{t('obs.full')}</Btn>}
      >
        <Region q={b.list} what={t('obs.what')} reserve={{ rows: 3 }} isEmpty={() => !r} empty={{ text: t('obs.empty') }}>
          {() =>
            r && (
              <>
                <div className={s.yb}>
                  {([[r.observed_details.length, t('obs.details')], [r.recurring_problems.length, t('obs.problems')], [r.next_steps.length, t('obs.steps')]] as const).map(([n, k]) => (
                    <div key={k}>
                      <b className="num">{n}</b>
                      <span>{k}</span>
                    </div>
                  ))}
                </div>
                {r.observed_details[0] && (
                  <p className={s.quote} data-selectable="">
                    {r.observed_details[0].detail}
                  </p>
                )}
              </>
            )
          }
        </Region>
      </Fold>
      {open && (
        <Sheet open title={t('obs.what')} width={480} onClose={() => setOpen(false)}>
          <BriefsSec no="01" />
        </Sheet>
      )}
    </div>
  );
}

/** The day's 出错, the very `/brief/day` errors the readout counts, newest first: a row opens its task, else its turn in
 *  诊断 › 对话轮次; a task's row with a trace also opens that trace. A coding session has nowhere to open. */
export function ErrorSheet({ errors, isToday, go, onClose }: { errors: WireBriefError[] | undefined; isToday: boolean; go: Go; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const dev = useDevMode();
  return (
    <Sheet open title={t('errors.title')} width={480} onClose={onClose}>
      <Region q={{ status: errors ? 'success' : 'pending', data: errors && [...errors].sort((a, b) => b.at - a.at) }} what={t('errors.title')} reserve={{ rows: 3 }} empty={{ text: t(isToday ? 'errors.emptyToday' : 'errors.emptyDay') }}>
        {(list) => (
          <div className={s.rows}>
            {list.map((e) => {
              const kind = t(`errors.kind.${e.kind}`);
              const untitled = t(`errors.untitled.${e.kind}`);
              const trace = e.trace_id ?? e.turn_id;
              const open: NavTarget | null = e.task_id ? { page: 'tasks', sel: toCanonical(e.task_id) } : dev && trace ? { page: 'diag', tab: 'turns', turn: trace } : null;
              return (
                <div key={`${e.kind}:${e.id}:${e.at}`} className={s.er}>
                  <Row
                    height="compact"
                    category={e.task_id ? 'mission' : 'neutral'}
                    title={e.title ?? untitled}
                    sub={
                      <>
                        <span className="num">{formatClock(secToMs(e.at))}</span> │ {kind}
                        {e.reason && ` │ ${e.reason}`}
                      </>
                    }
                    data-err
                    disabled={!open}
                    onClick={() => open && go(open)}
                  />
                  {dev && e.task_id && trace && (
                    <Btn size="sm" variant="text" onClick={() => go({ page: 'diag', tab: 'turns', turn: trace })}>
                      {t('common:nav.chatTurns')} ›
                    </Btn>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Region>
    </Sheet>
  );
}

const reminderRow = (r: Reminder) => (
  <Row key={r.id} height="compact" title={r.title} sub={i18next.t(r.triggered ? 'overview:ov.reminded' : 'overview:ov.notDue')} right={<span className="num">{formatClock(r.due_at)}</span>} />
);

export function OverviewTab(p: OverviewTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { day, isToday } = p;
  const sw = day.switches;
  const work = sw.agent || sw.code;
  const ids = readouts(day, p.pins);
  const her = day.her.lines[0];
  const latest = p.done?.[0];
  const lastConv = p.convs?.[0];
  const reminders = (list: Reminder[]) => {
    const ahead = list.filter((r) => !r.triggered);
    const past = list.filter((r) => r.triggered);
    // The ones already rung fold away only when the list is longer than a fold's 3 flat rows.
    const foldPast = list.length > 3 && past.length > 0;
    return list.length ? (
      <div className={s.rows}>
        {(foldPast ? ahead : list).map(reminderRow)}
        {foldPast && (
          <Fold id="reminded" label={t('ov.reminded')} count={past.length} summary={past.map((r) => `${r.title} ${formatClock(r.due_at)}`).join(' │ ')}>
            <div className={s.rows}>{past.map(reminderRow)}</div>
          </Fold>
        )}
      </div>
    ) : (
      <Empty inline title={t('ov.remindersEmptyToday')} />
    );
  };
  return (
    <div className={s.ov} data-tab="ov">
      {/* The day's line on its title's row; that it is counted here, not written by her, is in the ⓘ. */}
      <section className={`${s.pn} ${s.sum}`} aria-label={t(isToday ? 'ov.summaryToday' : 'ov.summaryDay')}>
        <SecHead title={t(isToday ? 'ov.summaryToday' : 'ov.summaryDay')} info={p.line?.origin === 'local' ? t(isToday ? 'ov.localToday' : 'ov.localDay') : undefined} rule={false} />
        <p className={s.line} data-selectable="">
          {p.line === undefined ? '—' : (p.line?.text ?? t('ov.noLine'))}
        </p>
      </section>
      <ul className={s.band} aria-label={t('ov.readouts')}>
        {ids.map((id) => {
          const meta = ITEMS[id];
          const it = day.items[id];
          const diff = it.avg7 == null ? null : it.today - it.avg7;
          const link = p.links[id];
          return (
            <li key={id} className={s.ro} data-item={id} data-err={(id === 'err' && it.today > 0) || undefined}>
              {link && <button type="button" className={s.hit} aria-label={t('ov.readoutAria', { name: meta.name, amount: amountText(id, it.today), to: link.to })} onClick={link.open} />}
              <span className={`${s.v} num`}>{amount(id, it.today)}</span>
              <span className={s.k}>
                <span className={s.kn}>{meta.name}</span>
                {diff != null && <InfoTip label={t('ov.compareLabel', { name: meta.name })}>{t(diff < 0 ? 'ov.compareLess' : 'ov.compareMore', { amount: amountText(id, Math.abs(diff)) })}</InfoTip>}
              </span>
            </li>
          );
        })}
      </ul>
      <div className={s.cols}>
        <div className={s.col}>
          {isToday && work && <div className={s.pn}>{p.pending}</div>}
          {work && (
            <div className={s.pn}>
              <Fold
                id="done"
                variant="head"
                label={t(isToday ? 'ov.endedToday' : 'ov.endedDay')}
                count={p.done?.length}
                rows={p.done?.length}
                autoOpen={!!p.done?.some((x) => x.failed)}
                summary={latest && <>{t('ov.latest', { title: latest.task.title || t('ov.untitledTask') })} <span className="num">{formatClock(latest.task.updated_at)}</span></>}
              >
                <Region q={{ status: p.done ? 'success' : 'pending', data: p.done }} what={t('ov.doneWhat')} reserve={{ rows: 3 }} empty={{ text: t(isToday ? 'ov.doneEmptyToday' : 'ov.doneEmptyDay') }}>
                  {(rows) => (
                    <div className={s.rows}>
                      {rows.map(({ task, failed }) => (
                        <Row
                          key={task.id}
                          height="compact"
                          category="mission"
                          title={task.title || t('ov.untitledTask')}
                          sub={`${t(task.source === 'role' ? 'ov.roleTask' : 'ov.agentTask')}${failed ? ` │ ${t('common:status.error')}` : ''}`}
                          right={<span className="num">{formatClock(task.updated_at)}</span>}
                          data-err={failed || undefined}
                          onClick={() => p.onTask(task.id)}
                        />
                      ))}
                    </div>
                  )}
                </Region>
              </Fold>
            </div>
          )}
          <div className={s.pn}>
            <Fold
              id="convs"
              variant="head"
              label={t(isToday ? 'ov.convsToday' : 'ov.convsDay')}
              count={p.convs?.length}
              rows={p.convs?.length}
              autoOpen={p.convs === null}
              summary={lastConv && <>{t('ov.latest', { title: lastConv.title })} <span className="num">{formatClock(lastConv.turns[0]?.t0 ?? lastConv.updated_at)}</span></>}
            >
              <Region q={{ status: p.convs === undefined ? 'pending' : p.convs ? 'success' : 'error', data: p.convs ?? undefined, error: p.convs === null ? new Error(t('ov.convsError')) : undefined }} what={t('common:nav.chat')} reserve={{ rows: 3 }} empty={{ text: t('ov.convsEmpty') }}>
                {(rows) => (
                  <div className={s.rows}>
                    {rows.map((c) => (
                      <Row
                        key={c.id}
                        height="compact"
                        title={c.title}
                        sub={
                          <>
                            <span className="num">{formatClock(c.turns[0]?.t0 ?? c.updated_at)}</span> │ <Trans t={t} i18nKey="ov.turns" count={c.turns.length} components={{ num: <span className="num" /> }} />
                          </>
                        }
                        right={t('ov.open')}
                        onClick={() => p.goPage({ page: 'chat', conv: c.id })}
                      />
                    ))}
                  </div>
                )}
              </Region>
            </Fold>
          </div>
        </div>
        <div className={s.col}>
          {isToday && work && p.running && <div className={s.pn} data-nav-target="running">{p.running}</div>}
          {/* The snapshot holds only armed reminders and those rung today, so a past day has none to show. */}
          {isToday && (
            <Panel title={t('ov.reminders')} count={p.reminders?.length} nav="reminders">
              <Region q={{ status: p.reminders === undefined ? 'pending' : p.reminders ? 'success' : 'error', data: p.reminders ?? undefined }} what={t('ov.reminders')} reserve={{ rows: 3 }} isEmpty={() => false}>
                {reminders}
              </Region>
            </Panel>
          )}
          {sw.read ? (
            <ObsBrief date={day.date} />
          ) : (
            <Panel title={t(isToday ? 'ov.herToday' : 'ov.herDay')} right={<Btn size="sm" variant="text" onClick={() => p.go('char')}>{t('ov.herMore')}</Btn>}>
              {her ? (
                <div className={s.said}>
                  <p data-selectable="">{her.text}</p>
                  <footer>
                    <span className={s.kind} data-kind={her.kind}>
                      {t(`ov.kind.${her.kind}`)}
                    </span>
                    <span className="num">{formatClock(her.at * 1000)}</span>
                    <span>{t(`her.note.${her.kind}`)}</span>
                  </footer>
                </div>
              ) : (
                <Empty inline title={t(isToday ? 'ov.herEmptyToday' : 'ov.herEmptyDay')} />
              )}
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
