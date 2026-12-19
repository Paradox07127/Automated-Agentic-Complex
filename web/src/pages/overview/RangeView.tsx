// 每日简报 │ 7 天 / 30 天：数字块，按天的对话日历（一天一格，深浅是对话次数，点一格看这一天），右栏「角色 | 动作 | 应用」。
import { tKey } from '../../i18n';
import type { BriefRange } from './briefDay';
import { CalScale, DayCalendar, Tally } from './Charts';
import type { Go } from './nav';
import { StatPanel } from '../../ui/game';
import { AppRows, ClipRows, Kpis, OffNote, Side, StanceRows, type Kpi, type SideTab } from './Parts';
import { hm, md, sum } from './stats';
import s from './Stats.module.css';

export interface RangeViewProps {
  range: BriefRange;
  view: '7' | '30';
  today: string;
  /** The first day the 日 view opens: the history retention. */
  min: string;
  /** Why a day before `min` does not open. */
  minReason: string;
  side: SideTab;
  onSide: (t: SideTab) => void;
  go: Go;
  /** Opens one day of the range in the 日 view. */
  onDay: (date: string) => void;
}

type Metric = 'active_min' | 'said';

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:stats.${key}`, opts);

const fmtOf = (m: Metric) => (m === 'active_min' ? hm : (v: number) => String(Math.round(v)));

const total = (d: BriefRange['days'][number], m: Metric) => d.total[m];

/** The busiest day of a metric: `M.DD │ value`, none when every day is 0. */
function peak(range: BriefRange, m: Metric): string | null {
  const best = range.days.reduce<{ date: string; v: number } | null>((b, d) => (total(d, m) > (b?.v ?? 0) ? { date: d.date, v: total(d, m) } : b), null);
  return best && t('kpi.peak', { date: md(best.date), value: fmtOf(m)(best.v) });
}

function kpis(range: BriefRange): Kpi[] {
  // Averages are per recorded day, the same days the calendar's mean counts.
  const n = range.days.filter((d) => d.recorded).length;
  const daily = (v: number) => (n ? t('kpi.daily', { value: +(v / n).toFixed(1) }) : t('kpi.none'));
  const all = (m: keyof BriefRange['days'][number]['total']) => sum(range.days.map((d) => d.total[m]));
  const sw = range.switches;
  const active = all('active_min');
  const said = all('said');
  const list: Kpi[] = [
    {
      id: 'active',
      label: t('kpi.activeAvg'),
      value: sw.scr && n ? hm(active / n) : '—',
      said: sw.scr && n ? hm(active / n) : t('kpi.none'),
      note: sw.scr ? (peak(range, 'active_min') ?? t('kpi.noAvg')) : t('kpi.scrOff'),
    },
    { id: 'said', label: t('kpi.said'), value: said, said: String(said), note: [daily(said), peak(range, 'said')].filter(Boolean).join(' │ ') },
  ];
  if (sw.agent || sw.code) {
    const done = all('done');
    list.push({ id: 'done', label: t('kpi.done'), value: done, said: String(done), note: daily(done) });
  }
  const err = all('err');
  list.push({ id: 'err', label: t('kpi.err'), value: err, said: String(err), note: daily(err) });
  return list;
}

export function RangeView({ range, view, today, min, minReason, side, onSide, go, onDay }: RangeViewProps) {
  const sw = range.switches;
  const self = sum(range.days.map((d) => d.total.self));
  const replied = sum(range.days.map((d) => d.total.replied));
  const appsFrom = range.apps_from;
  const partial = appsFrom && appsFrom > range.from ? t('apps.since', { date: md(appsFrom), count: range.days.filter((d) => d.date >= appsFrom).length }) : undefined;
  const title = t('cal.title', { from: md(range.from), to: md(range.to) });
  const kept = range.days.filter((d) => d.recorded);
  const best = kept.reduce<BriefRange['days'][number] | null>((b, d) => (d.total.said > (b?.total.said ?? 0) ? d : b), null);
  return (
    <div className={s.span} data-view={view}>
      <Kpis list={kpis(range)} />
      <StatPanel
        title={title}
        className={s.main}
        right={
          <span className={s.legend}>
            <CalScale />
            {kept.length < range.days.length && (
              <span>
                <i data-none />
                {t('cal.none')}
              </span>
            )}
            {kept.length > 0 && <span>{t('cal.mean', { value: +(sum(kept.map((d) => d.total.said)) / kept.length).toFixed(1) })}</span>}
            {best && <span>{t('cal.peak', { date: md(best.date), value: best.total.said })}</span>}
          </span>
        }
      >
        <DayCalendar days={range.days} today={today} min={min} minReason={minReason} label={title} onPick={onDay} />
      </StatPanel>
      <Side
        title={t(`side.range${view}`)}
        tab={side}
        onTab={onSide}
        her={
          <>
            <StanceRows states={range.states} />
            <Tally name={t('her.self')} note="" value={t('lines', { count: self })} />
            <Tally name={t('her.reply')} note="" value={t('lines', { count: replied })} />
          </>
        }
        clips={<ClipRows clips={range.clips} />}
        apps={
          !sw.scr ? (
            <OffNote plugin="screen_awareness" what={t('apps.off')} go={go} />
          ) : appsFrom ? (
            <AppRows apps={range.apps} note={partial} />
          ) : (
            <p className={s.sub}>{t('apps.expired')}</p>
          )
        }
      />
    </div>
  );
}
