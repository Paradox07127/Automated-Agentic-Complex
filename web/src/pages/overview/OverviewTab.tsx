// 每日简报 › 总览：今日一句和 6 块读数，左栏待处理（今天）、今日结束和今日对话，右栏进行中（今天）、提醒和前一天的观察日报（关着时换成她这一天的一句）。
// 一屏只有读数块和深灰行两种部件；列表过 4 行时其余收进「另有 N 项」，日报的第一条记录收在它的行里。
// 读数点开它数的那些：异常是这一天的异常列表，其余去各自的页面或页签；和近 7 日均值的对比在明细页。
import { useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { dayKey, formatClock } from '../../domain';
import { toCanonical } from '../../domain/ids';
import { secToMs } from '../../domain/units';
import type { WireBriefError } from '../../domain/wire';
import type { Task } from '../../domain/work';
import i18next from '../../i18n';
import { Btn, Empty, InfoTip, Region, Row, Sheet } from '../../ui';
import { useDevMode } from '../../shell/devMode';
import { BriefsSec } from '../observe/BriefsSec';
import { useBriefs } from '../observe/useBriefs';
import { DRow, DRows, Sec } from './Brief';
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
  if (meta.kind === 'usd') return <>${v.toFixed(2)}</>;
  return <>{+v.toFixed(1)}{unit && <small>{unit}</small>}</>;
}

/** The same amount as plain text, for the readout's name. */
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

/** The daily observation brief of the day before `date` as one row: its three counts; open, its first detail; 查看全文 opens the list. */
function ObsBrief({ date }: { date: string }) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const b = useBriefs();
  const [open, setOpen] = useState(false);
  const [y = 0, m = 1, d = 1] = date.split('-').map(Number);
  const want = dayKey(new Date(y, m - 1, d - 1).getTime());
  const r = b.reports.find((x) => x.period === 'daily' && x.date === want && x.state === 'completed');
  const full = (
    <Btn size="sm" variant="text" onClick={() => setOpen(true)}>
      {t('obs.full')}
    </Btn>
  );
  return (
    <Sec title={t('obs.label')} nav="obs">
      <Region q={b.list} what={t('obs.what')} reserve={{ rows: 1 }} isEmpty={() => !r} empty={{ text: t('obs.empty') }}>
        {() =>
          r && (
            <DRow
              data-obs=""
              title={t('obs.summary', { details: r.observed_details.length, problems: r.recurring_problems.length, steps: r.next_steps.length })}
              end={full}
              body={
                r.observed_details[0] && (
                  <p className={s.quote} data-selectable="">
                    {r.observed_details[0].detail}
                  </p>
                )
              }
            />
          )
        }
      </Region>
      {open && (
        <Sheet open title={t('obs.what')} width={480} onClose={() => setOpen(false)}>
          <BriefsSec no="01" />
        </Sheet>
      )}
    </Sec>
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
  <DRow
    key={r.id}
    title={r.title}
    end={
      <>
        {r.triggered && i18next.t('overview:ov.reminded')}
        <span className="num">{formatClock(r.due_at)}</span>
      </>
    }
  />
);

export function OverviewTab(p: OverviewTabProps) {
  const { t } = useTranslation(['overview', 'common', 'plugins']);
  const { day, isToday } = p;
  const sw = day.switches;
  const work = sw.agent || sw.code;
  const ids = readouts(day, p.pins);
  const her = day.her.lines[0];
  const reminders = (list: Reminder[]) => {
    const ahead = list.filter((r) => !r.triggered);
    const past = list.filter((r) => r.triggered);
    // The ones already rung fold away only when the list is longer than 3 rows.
    const foldPast = list.length > 3 && past.length > 0;
    return list.length ? (
      <div className={s.rows}>
        {(foldPast ? ahead : list).map(reminderRow)}
        {foldPast && <DRow title={t('ov.reminded')} sub={past.map((r) => `${r.title} ${formatClock(r.due_at)}`).join(' │ ')} end={<span className="num">{past.length}</span>} body={<div className={s.rows}>{past.map(reminderRow)}</div>} />}
      </div>
    ) : (
      <Empty inline title={t('ov.remindersEmptyToday')} />
    );
  };
  const summary = t(isToday ? 'ov.summaryToday' : 'ov.summaryDay');
  return (
    <div className={s.ov} data-tab="ov">
      {/* The day's line on its title's row; that it is counted here, not written by her, is in the ⓘ. */}
      <div className={s.sum}>
      <Sec
        title={summary}
        after={
          <>
            {p.line?.origin === 'local' && <InfoTip>{t(isToday ? 'ov.localToday' : 'ov.localDay')}</InfoTip>}
            <span className={s.line} data-selectable="">
              {p.line === undefined ? '—' : (p.line?.text ?? t('ov.noLine'))}
            </span>
          </>
        }
      />
        <ul className={s.tiles} aria-label={t('ov.readouts')}>
          {ids.map((id, i) => {
            const meta = ITEMS[id];
            const it = day.items[id];
            const link = p.links[id];
            return (
              <li key={id} className={s.tile} data-item={id} data-err={(id === 'err' && it.today > 0) || undefined}>
                {link && <button type="button" className={s.hit} aria-label={t('ov.readoutAria', { name: meta.name, amount: amountText(id, it.today), to: link.to })} onClick={link.open} />}
                <span className={`${s.no} num`} aria-hidden="true">
                  {String(i + 1).padStart(2, '0')}
                </span>
                <span className={`${s.v} num`}>{amount(id, it.today)}</span>
                <span className={s.k}>{meta.name}</span>
              </li>
            );
          })}
        </ul>
      </div>
      <div className={s.cols}>
        <div className={s.col}>
          {isToday && work && p.pending}
          {work && (
            <Sec title={t(isToday ? 'ov.endedToday' : 'ov.endedDay')} count={p.done?.length} nav="done">
              <Region q={{ status: p.done ? 'success' : 'pending', data: p.done }} what={t('ov.doneWhat')} reserve={{ rows: 3 }} empty={{ text: t(isToday ? 'ov.doneEmptyToday' : 'ov.doneEmptyDay') }}>
                {(rows) => (
                  <DRows
                    list={rows}
                    more={(rest) => rest.map((x) => x.task.title || t('ov.untitledTask')).join(' │ ')}
                    row={({ task, failed }) => (
                      <DRow
                        key={task.id}
                        data-task={task.id}
                        tone={failed ? 'fail' : undefined}
                        title={task.title || t('ov.untitledTask')}
                        sub={`${t(task.source === 'role' ? 'ov.roleTask' : 'ov.agentTask')}${failed ? ` │ ${t('common:status.error')}` : ''}`}
                        end={<span className="num">{formatClock(task.updated_at)}</span>}
                        onClick={() => p.onTask(task.id)}
                      />
                    )}
                  />
                )}
              </Region>
            </Sec>
          )}
          <Sec title={t(isToday ? 'ov.convsToday' : 'ov.convsDay')} count={p.convs?.length} nav="convs">
            <Region q={{ status: p.convs === undefined ? 'pending' : p.convs ? 'success' : 'error', data: p.convs ?? undefined, error: p.convs === null ? new Error(t('ov.convsError')) : undefined }} what={t('common:nav.chat')} reserve={{ rows: 3 }} empty={{ text: t('ov.convsEmpty') }}>
              {(rows) => (
                <DRows
                  list={rows}
                  more={(rest) => rest.map((c) => c.title).join(' │ ')}
                  row={(c) => (
                    <DRow
                      key={c.id}
                      title={c.title}
                      sub={<Trans t={t} i18nKey="ov.turns" count={c.turns.length} components={{ num: <span className="num" /> }} />}
                      end={<span className="num">{formatClock(c.turns[0]?.t0 ?? c.updated_at)}</span>}
                      label={`${c.title}，${t('ov.open')}`}
                      onClick={() => p.goPage({ page: 'chat', conv: c.id })}
                    />
                  )}
                />
              )}
            </Region>
          </Sec>
        </div>
        <div className={s.col}>
          {isToday && work && p.running && <div data-nav-target="running">{p.running}</div>}
          {/* The snapshot holds only armed reminders and those rung today, so a past day has none to show. */}
          {isToday && (
            <Sec title={t('ov.reminders')} count={p.reminders?.length} nav="reminders">
              <Region q={{ status: p.reminders === undefined ? 'pending' : p.reminders ? 'success' : 'error', data: p.reminders ?? undefined }} what={t('ov.reminders')} reserve={{ rows: 3 }} isEmpty={() => false}>
                {reminders}
              </Region>
            </Sec>
          )}
          {sw.read ? (
            <ObsBrief date={day.date} />
          ) : (
            <Sec
              title={t(isToday ? 'ov.herToday' : 'ov.herDay')}
              right={
                <Btn size="sm" variant="text" onClick={() => p.go('char')}>
                  {t('ov.herMore')}
                </Btn>
              }
            >
              {her ? (
                <DRow
                  title={her.text}
                  sub={t(`her.note.${her.kind}`)}
                  end={
                    <>
                      <span className={s.kind} data-kind={her.kind}>
                        {t(`ov.kind.${her.kind}`)}
                      </span>
                      <span className="num">{formatClock(her.at * 1000)}</span>
                    </>
                  }
                />
              ) : (
                <Empty inline title={t(isToday ? 'ov.herEmptyToday' : 'ov.herEmptyDay')} />
              )}
            </Sec>
          )}
        </div>
      </div>
    </div>
  );
}
