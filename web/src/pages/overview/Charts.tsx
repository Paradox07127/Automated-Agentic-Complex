// 统计页的图：每小时柱（按工作、沟通、娱乐、其他，或按她的姿态堆叠）、事件标记、角色状态带、观察状态带、按天的对话日历。每张图是一张 SVG（不给格子开层），旁边一张只给读屏的表。
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { tKey } from '../../i18n';
import { STANCES, type BriefRangeDay, type Stance } from './briefDay';
import type { EventKind } from './events';
import { CAT_GROUPS, heatLevel, md, type HourStack } from './stats';
import s from './Stats.module.css';

/** A table only a screen reader reads: one row per label, its value cells after it. */
function SrTable({ label, head, rows }: { label: string; head: string[]; rows: Array<[string, Array<number | string>]> }) {
  return (
    <div className={s.sr}>
      <table aria-label={label}>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, values]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              {values.map((v, i) => (
                <td key={i}>{typeof v === 'number' ? Math.round(v) : v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);

export interface Span {
  kind: 'pause' | 'meeting';
  /** Fractions of the day, 0–1. */
  a: number;
  b: number;
}

/** An event on the lane under the bars: `at` a fraction of the day. */
export interface LaneMark {
  key: string;
  at: number;
  kind: EventKind;
  title: string;
}

export interface HourChartProps {
  /** Minutes by hour, at the computer or of hers on the desktop: each bar's height. */
  hours: number[];
  /** The same bars split into parts; null draws them in one colour. */
  stack: HourStack | null;
  /** Her stance with the most minutes in each hour; null draws no band. */
  band: Array<Stance | null> | null;
  avg: number[] | null;
  marks: LaneMark[];
  quiet: Span[];
  label: string;
}

/** Minutes by hour, the 7 days' same-hour mean as a dashed line, the day's events on a lane, then her
 *  stance band, the observation band and the axis. */
export function HourChart({ hours, stack, band, avg, marks, quiet, label }: HourChartProps) {
  const { t } = useTranslation('overview');
  const top = 60;
  const points = avg?.map((v, h) => `${h * 10 + 5},${top - Math.min(top, v)}`).join(' ');
  const bar = (h: number, v: number) => {
    const height = Math.min(top, v);
    if (height <= 0) return null;
    if (!stack) return <rect key={h} className={s.bar} x={h * 10 + 0.6} y={top - height} width={8.8} height={height} />;
    // Stacked from the bottom.
    let y = top;
    const scale = height / Math.max(v, 1e-9);
    return (
      <g key={h}>
        {(stack.rows[h] ?? []).map((part, i) => {
          const hgt = part * scale;
          if (hgt <= 0) return null;
          y -= hgt;
          return <rect key={i} className={s.bar} data-cat={stack.of === 'cat' ? CAT_GROUPS[i] : undefined} data-state={stack.of === 'state' ? STANCES[i] : undefined} x={h * 10 + 0.6} y={y} width={8.8} height={hgt} />;
        })}
      </g>
    );
  };
  return (
    <div className={s.hour}>
      <svg className={s.bars} viewBox={`0 0 240 ${top}`} preserveAspectRatio="none" aria-hidden="true">
        {hours.map((v, h) => bar(h, v))}
        {points && <polyline className={s.avg} points={points} />}
      </svg>
      <div className={s.lane} role="img" aria-label={t('stats.hour.lane')}>
        {marks.map((m) => (
          <i key={m.key} className={s.mark} data-kind={m.kind} title={m.title} style={{ left: `${m.at * 100}%` }} />
        ))}
      </div>
      {band && (
        <svg className={s.her} viewBox="0 0 24 1" preserveAspectRatio="none" role="img" aria-label={t('stats.her.band')}>
          {band.map((st, h) => (st ? <rect key={h} data-state={st} x={h} y={0} width={1} height={1} /> : null))}
        </svg>
      )}
      <div className={s.band} aria-label={t('stats.quiet.band')} role="img">
        {quiet.map((q) => (
          <i key={`${q.kind}${q.a}`} className={s.quiet} data-kind={q.kind} style={{ left: `${q.a * 100}%`, width: `${(q.b - q.a) * 100}%` }} />
        ))}
      </div>
      <div className={`${s.axis} num`} aria-hidden="true">
        {[0, 6, 12, 18, 24].map((h) => (
          <span key={h} style={{ left: `${(h / 24) * 100}%` }}>
            {h}
          </span>
        ))}
      </div>
      <SrTable label={label} head={[t('stats.hour.hour'), t('stats.hour.minutes')]} rows={HOURS.map((h) => [String(h), [hours[h] ?? 0]])} />
      {band && <SrTable label={t('stats.her.band')} head={[t('stats.hour.hour'), t('stats.her.state')]} rows={HOURS.map((h) => [String(h), [band[h] ? tKey(`overview:stats.state.${band[h]}`) : '—']])} />}
    </div>
  );
}

/** One cell a day of a range, shaded by how often she and you talked; a cell opens its day. 7 days stand in one row of
 *  big cells, more in a calendar a week a row, Monday first. A day agentd kept no record of is hatched and opens nothing;
 *  a day before `min` opens nothing either and says `minReason`. */
export function DayCalendar({ days, today, min, minReason, label, onPick }: { days: BriefRangeDay[]; today: string; min: string; minReason: string; label: string; onPick: (date: string) => void }) {
  const { t } = useTranslation('overview');
  const said = days.filter((d) => d.recorded && d.total.said > 0).map((d) => d.total.said);
  const lo = Math.min(...said);
  const hi = Math.max(...said);
  const week = days.length <= 7;
  const lead = days[0] ? (new Date(`${days[0].date}T12:00:00`).getDay() + 6) % 7 : 0;
  return (
    <div className={s.cal} data-week={week || undefined}>
      {!week && (
        <div className={s.calHead} aria-hidden="true">
          {[1, 2, 3, 4, 5, 6, 0].map((wd) => (
            <span key={wd}>{tKey(`overview:stats.weekday.${wd}`)}</span>
          ))}
        </div>
      )}
      <div className={s.calGrid} style={{ '--weeks': Math.ceil((lead + days.length) / 7) } as CSSProperties}>
        {days.map((d, i) => {
          const none = !d.recorded;
          const tip = none ? t('stats.cal.none') : t('stats.cal.tip', { count: d.total.said, self: d.total.self, reply: d.total.replied });
          const gone = !none && d.date < min;
          const wd = new Date(`${d.date}T12:00:00`).getDay();
          return (
            <button
              key={d.date}
              type="button"
              className={s.calCell}
              data-cal-day={d.date}
              data-l={none ? undefined : heatLevel(d.total.said, lo, hi)}
              data-none={none || undefined}
              data-cur={d.date === today || undefined}
              title={gone ? minReason : tip}
              aria-label={`${md(d.date)} ${tip}${gone ? ` │ ${minReason}` : ''}`}
              style={week ? undefined : { gridColumnStart: ((lead + i) % 7) + 1 }}
              disabled={none || gone}
              onClick={() => onPick(d.date)}
            >
              <span className={`${s.calDate} num`}>
                {week && <em>{tKey(`overview:stats.weekday.${wd}`)}</em>}
                {md(d.date)}
              </span>
              {!none && <b className="num">{d.total.said}</b>}
            </button>
          );
        })}
      </div>
      <SrTable label={label} head={[t('stats.cal.day'), t('stats.cal.count')]} rows={days.map((d) => [md(d.date), [d.recorded ? d.total.said : '—']])} />
    </div>
  );
}

/** The scale of the calendar: 少 · the five levels · 多. */
export function CalScale() {
  const { t } = useTranslation('overview');
  return (
    <span className={s.scale} aria-hidden="true">
      {t('stats.cal.less')}
      {[0, 1, 2, 3, 4].map((l) => (
        <i key={l} data-l={l} />
      ))}
      {t('stats.cal.more')}
    </span>
  );
}

/** A row of a ranking: name, a bar against the largest, the figure and an optional grey note in place of the bar. */
export function Tally({ name, frac, tone, value, note, title }: { name: string; frac?: number; tone?: string; value: ReactNode; note?: string; title?: string }) {
  return (
    <div className={s.tally} title={title}>
      <span className={s.tName} title={name}>
        {name}
      </span>
      {frac != null ? (
        <span className={s.tBar}>
          <i data-tone={tone} style={{ width: `${Math.max(0, Math.min(1, frac)) * 100}%` }} />
        </span>
      ) : (
        <span className={s.tNote} title={note}>
          {note}
        </span>
      )}
      <span className={`${s.tVal} num`}>{value}</span>
    </div>
  );
}
