// 每日简报 │ 7 天 / 30 天：数字块，24 小时 × 每天的热点图（在电脑前 / 和她说话 / 任务），每天柱，右栏「她 | 动作 | 应用」。
import { useState } from 'react';
import i18next, { tKey } from '../../i18n';
import { GameSeg } from '../../ui/game';
import type { BriefRange } from './briefDay';
import { DayBars, HeatScale, Heatmap, Tally } from './Charts';
import type { Go } from './nav';
import { AppRows, ClipRows, Kpis, OffNote, Panel, Side, StanceRows, type Kpi, type SideTab } from './Parts';
import { hm, md, METRICS, sum, type Metric } from './stats';
import s from './Stats.module.css';

export interface RangeViewProps {
  range: BriefRange;
  view: '7' | '30';
  today: string;
  side: SideTab;
  onSide: (t: SideTab) => void;
  go: Go;
}

const t = (key: string, opts?: Record<string, unknown>) => tKey(`overview:stats.${key}`, opts);

const fmtOf = (m: Metric) => (m === 'active_min' ? hm : (v: number) => String(Math.round(v)));

/** A day's total of a metric; tasks counts the ones done. */
const total = (d: BriefRange['days'][number], m: Metric) => d.total[m === 'tasks' ? 'done' : m];

/** The busiest day of a metric: `M.DD │ value`, none when every day is 0. */
function peak(range: BriefRange, m: Metric): string | null {
  const best = range.days.reduce<{ date: string; v: number } | null>((b, d) => (total(d, m) > (b?.v ?? 0) ? { date: d.date, v: total(d, m) } : b), null);
  return best && t('kpi.peak', { date: md(best.date), value: fmtOf(m)(best.v) });
}

function kpis(range: BriefRange): Kpi[] {
  const n = Math.max(1, range.days.length);
  const all = (m: keyof BriefRange['days'][number]['total']) => sum(range.days.map((d) => d.total[m]));
  const sw = range.switches;
  const active = all('active_min');
  const said = all('said');
  const list: Kpi[] = [
    {
      id: 'active',
      label: t('kpi.activeAvg'),
      value: sw.scr ? hm(active / n) : '—',
      said: sw.scr ? hm(active / n) : t('kpi.none'),
      note: sw.scr ? (peak(range, 'active_min') ?? t('kpi.noAvg')) : t('kpi.scrOff'),
    },
    { id: 'said', label: t('kpi.said'), value: said, said: String(said), note: [t('kpi.daily', { value: +(said / n).toFixed(1) }), peak(range, 'said')].filter(Boolean).join(' │ ') },
  ];
  if (sw.agent || sw.code) {
    const done = all('done');
    list.push({ id: 'done', label: t('kpi.done'), value: done, said: String(done), note: t('kpi.daily', { value: +(done / n).toFixed(1) }) });
  }
  const err = all('err');
  list.push({ id: 'err', label: t('kpi.err'), value: err, said: String(err), note: t('kpi.daily', { value: +(err / n).toFixed(1) }) });
  return list;
}

export function RangeView({ range, view, today, side, onSide, go }: RangeViewProps) {
  const sw = range.switches;
  const off: Partial<Record<Metric, string>> = { ...(!sw.scr && { active_min: i18next.t('shell:switches.offReason', { name: i18next.t('plugins:screen_awareness') }) }), ...(!sw.agent && !sw.code && { tasks: t('metric.tasksOff') }) };
  const [picked, setMetric] = useState<Metric>(sw.scr ? 'active_min' : 'said');
  const metric = off[picked] ? 'said' : picked;
  const days = range.days.map((d) => d.date);
  const fmt = fmtOf(metric);
  const title = t('heat.title', { from: md(range.from), to: md(range.to) });
  const self = sum(range.days.map((d) => d.total.self));
  const replied = sum(range.days.map((d) => d.total.replied));
  const partial = range.apps_from && range.apps_from > range.from ? t('apps.since', { date: md(range.apps_from) }) : undefined;
  return (
    <div className={s.span} data-view={view}>
      <Kpis list={kpis(range)} />
      <Panel
        title={title}
        wide
        right={
          <>
            <GameSeg size="compact" label={t('metric.label')} value={metric} onChange={(v) => setMetric(v as Metric)} options={METRICS.map((m) => ({ value: m, label: t(`metric.${m}`), disabled: !!off[m], ...(off[m] && { title: off[m] }) }))} />
            <HeatScale />
          </>
        }
      >
        <Heatmap days={days} values={range.days.map((d) => d[metric])} today={today} label={`${title} │ ${t(`metric.${metric}`)}`} />
      </Panel>
      <Panel title={t('days.title')} right={<span>{t(`metric.${metric}`)}</span>}>
        <DayBars days={days} totals={range.days.map((d) => total(d, metric))} today={today} fmt={fmt} label={t('days.table', { name: t(`metric.${metric}`) })} />
      </Panel>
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
        apps={sw.scr ? <AppRows apps={range.apps} note={partial} /> : <OffNote plugin="screen_awareness" what={t('apps.off')} go={go} />}
      />
    </div>
  );
}
