import { tKey } from '../../i18n';
import type { BriefRange } from './briefDay';
import { CalScale, DayCalendar, Tally } from './Charts';
import type { Go } from '../../shell/nav';
import { StatPanel } from '../../ui/game';
import { AppRows, ClipRows, Kpis, OffNote, StanceRows, type Kpi } from './Parts';
import { WeekReport } from './Report';
import { hm, md, sum, usd } from './stats';
import s from './Stats.module.css';

export interface RangeViewProps {
  range: BriefRange;
  view: '7' | '30';
  today: string;
  /** The first day the 日 view opens: the history retention. */
  min: string;
  minReason: string;
  go: Go;
  onDay: (date: string) => void;
}

type Metric = 'active_min' | 'said';

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:stats.${key}`, opts);

/** The day with the most of a metric; null when every day is 0. */
const busiest = (range: BriefRange, m: Metric) =>
  range.days.reduce<BriefRange['days'][number] | null>((b, d) => (d.total[m] > (b?.total[m] ?? 0) ? d : b), null);

function peak(range: BriefRange): string | null {
  const best = busiest(range, 'active_min');
  return best && t('kpi.peak', { date: md(best.date), value: hm(best.total.active_min) });
}

function kpis(range: BriefRange): Kpi[] {
  // Averages are per recorded day, the same days the calendar's mean counts.
  const n = range.days.filter((d) => d.recorded).length;
  const daily = (v: number, fmt = (x: number) => String(+x.toFixed(1))) => (n ? t('kpi.daily', { value: fmt(v / n) }) : t('kpi.none'));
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
      note: sw.scr ? (peak(range) ?? t('kpi.noAvg')) : t('kpi.scrOff'),
    },
    { id: 'said', label: t('kpi.said'), value: said, said: String(said), note: daily(said) },
  ];
  if (sw.agent || sw.code) {
    const done = all('done');
    list.push({ id: 'done', label: t('kpi.done'), value: done, said: String(done), note: daily(done) });
  }
  const err = all('err');
  list.push({ id: 'err', label: t('kpi.err'), value: err, said: String(err), note: daily(err) });
  const mem = all('mem');
  list.push({ id: 'mem', label: t('kpi.mem'), value: mem, said: String(mem), note: daily(mem) });
  const cost = all('cost');
  list.push({ id: 'cost', label: t('kpi.cost'), value: usd(cost), said: usd(cost), note: daily(cost, usd) });
  return list;
}

export function RangeView({ range, view, today, min, minReason, go, onDay }: RangeViewProps) {
  const sw = range.switches;
  const self = sum(range.days.map((d) => d.total.self));
  const replied = sum(range.days.map((d) => d.total.replied));
  const appsFrom = range.apps_from;
  const partial = appsFrom && appsFrom > range.from ? t('apps.since', { date: md(appsFrom), count: range.days.filter((d) => d.date >= appsFrom).length }) : undefined;
  const title = t('cal.title', { from: md(range.from), to: md(range.to) });
  const kept = range.days.filter((d) => d.recorded);
  const best = busiest(range, 'said');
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
      {view === '7' && <WeekReport from={range.from} to={range.to} />}
      <StatPanel title={t(`side.range${view}`)} className={s.totals}>
        <div className={s.list}>
          <StanceRows states={range.states} />
          <Tally name={t('her.self')} note="" value={t('lines', { count: self })} />
          <Tally name={t('her.reply')} note="" value={t('lines', { count: replied })} />
          <h4>{t('side.apps')}</h4>
          {!sw.scr ? (
            <OffNote plugin="screen_awareness" what={t('apps.off')} go={go} />
          ) : appsFrom ? (
            <AppRows apps={range.apps} note={partial} />
          ) : (
            <p className={s.sub}>{t('apps.expired')}</p>
          )}
          <h4>{t('side.clips')}</h4>
          <ClipRows clips={range.clips} />
        </div>
      </StatPanel>
    </div>
  );
}
