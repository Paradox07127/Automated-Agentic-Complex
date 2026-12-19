// 统计页的图：每小时柱（按应用类别堆叠）和角色状态带、观察状态带、热点图、每天柱。每张图是一张 SVG（不给格子开层），旁边一张只给读屏的表。
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { tKey } from '../../i18n';
import type { Stance } from './briefDay';
import { heatLevel, md, sum, type HourStack } from './stats';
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

export interface HourChartProps {
  /** Minutes at the computer by hour: each bar's height. */
  hours: number[];
  /** The same bars split by app category; null draws them in one colour. */
  stack: HourStack | null;
  /** Her stance with the most minutes in each hour; null draws no band. */
  band: Array<Stance | null> | null;
  avg: number[] | null;
  quiet: Span[];
  label: string;
}

/** Minutes at the computer by hour, the 7 days' same-hour mean as a dashed line, then her stance band, the observation band and the axis. */
export function HourChart({ hours, stack, band, avg, quiet, label }: HourChartProps) {
  const { t } = useTranslation('overview');
  const top = 60;
  const points = avg?.map((v, h) => `${h * 10 + 5},${top - Math.min(top, v)}`).join(' ');
  const bar = (h: number, v: number) => {
    const height = Math.min(top, v);
    if (height <= 0) return null;
    if (!stack) return <rect key={h} className={s.bar} x={h * 10 + 1} y={top - height} width={8} height={height} />;
    // Stacked from the bottom: the categories in rank order, then what they leave of the hour's total.
    let y = top;
    const scale = height / Math.max(v, 1e-9);
    return (
      <g key={h}>
        {(stack.rows[h] ?? []).map((part, i) => {
          const hgt = part * scale;
          if (hgt <= 0) return null;
          y -= hgt;
          const seg = stack.keys[i] ?? 'fill';
          return <rect key={seg} className={s.bar} data-seg={i < stack.keys.length ? i : 'fill'} x={h * 10 + 1} y={y} width={8} height={hgt} />;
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

/** One row a day, one cell an hour; today's row framed. */
export function Heatmap({ days, values, today, label }: { days: string[]; values: number[][]; today: string; label: string }) {
  const { t } = useTranslation('overview');
  const max = Math.max(0, ...values.flat());
  const n = days.length;
  const dense = n > 10;
  const cur = days.indexOf(today);
  return (
    <div className={s.heat} data-dense={dense || undefined} style={{ '--rows': n } as CSSProperties}>
      <div className={`${s.heatDays} num`} aria-hidden="true">
        {days.map((d, i) => {
          const wd = new Date(`${d}T12:00:00`).getDay();
          const shown = !dense || i === cur || wd === 1;
          return (
            <span key={d} data-cur={i === cur || undefined}>
              {shown ? md(d) : ''}
              {shown && !dense && <em>{tKey(`overview:stats.weekday.${wd}`)}</em>}
            </span>
          );
        })}
      </div>
      <svg className={s.heatSvg} viewBox={`0 0 24 ${n}`} preserveAspectRatio="none" aria-hidden="true">
        {values.map((row, d) => row.map((v, h) => <rect key={`${d}-${h}`} x={h + 0.06} y={d + (dense ? 0.1 : 0.06)} width={0.88} height={dense ? 0.8 : 0.88} className={s.cell} data-l={heatLevel(v, max)} />))}
        {cur >= 0 && <rect className={s.curRow} x={0.02} y={cur + 0.02} width={23.96} height={0.96} />}
      </svg>
      <div className={`${s.heatAxis} num`} aria-hidden="true">
        {HOURS.map((h) => (
          <span key={h}>{h % 3 === 0 ? h : ''}</span>
        ))}
      </div>
      <SrTable label={label} head={[t('stats.heat.day'), ...HOURS.map(String)]} rows={days.map((d, i) => [md(d), values[i] ?? []])} />
    </div>
  );
}

/** The scale under a heat map: 少 · the five levels · 多. */
export function HeatScale() {
  const { t } = useTranslation('overview');
  return (
    <span className={s.scale} aria-hidden="true">
      {t('stats.heat.less')}
      {[0, 1, 2, 3, 4].map((l) => (
        <i key={l} data-l={l} />
      ))}
      {t('stats.heat.more')}
    </span>
  );
}

/** One bar a day with the range's daily mean dashed across; today's bar framed. */
export function DayBars({ days, totals, today, label, fmt }: { days: string[]; totals: number[]; today: string; label: string; fmt: (v: number) => string }) {
  const { t } = useTranslation('overview');
  const n = days.length;
  const top = Math.max(1, ...totals) * 1.15;
  const mean = n ? sum(totals) / n : 0;
  const y = (v: number) => 100 - (v / top) * 100;
  return (
    <div className={s.days}>
      <div className={s.daysPlot}>
        <svg className={s.bars} viewBox={`0 0 ${n * 10} 100`} preserveAspectRatio="none" aria-hidden="true">
          {totals.map((v, i) => (v > 0 ? <rect key={days[i]} className={s.bar} data-cur={days[i] === today || undefined} x={i * 10 + (n > 10 ? 1 : 2)} y={y(v)} width={n > 10 ? 8 : 6} height={100 - y(v)} /> : null))}
          {mean > 0 && <line className={s.mean} x1={0} x2={n * 10} y1={y(mean)} y2={y(mean)} />}
        </svg>
        {mean > 0 && (
          <b className={`${s.meanTag} num`} style={{ bottom: `${(mean / top) * 100}%` }}>
            {t('stats.days.mean', { value: fmt(mean) })}
          </b>
        )}
      </div>
      <div className={`${s.daysAxis} num`} style={{ '--n': n } as CSSProperties} aria-hidden="true">
        {days.map((d, i) => (
          <span key={d}>{n <= 10 || i % 5 === (n - 1) % 5 ? md(d) : ''}</span>
        ))}
      </div>
      <SrTable label={label} head={[t('stats.heat.day'), t('stats.days.total')]} rows={days.map((d, i) => [md(d), [totals[i] ?? 0]])} />
    </div>
  );
}

/** A row of a ranking: name, a bar against the largest, the figure and an optional grey note in place of the bar. */
export function Tally({ name, frac, tone, value, note, title }: { name: string; frac?: number; tone?: string; value: ReactNode; note?: string; title?: string }) {
  return (
    <div className={s.tally} title={title}>
      <span className={s.tName}>{name}</span>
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
