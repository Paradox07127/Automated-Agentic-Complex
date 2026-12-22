import { useMemo, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import '../i18n';
import { ChartBox, Hatch, useChart, useSvgId, zh, type ChartCommonProps } from './ChartBox';
import { linePath, niceTicks } from './scale';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { cx, fmtN, rulerTicks, seriesColors } from './v3';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import s from './ChartBox.module.css';

export type Pt = [number, number | null];

export interface LineSeries {
  id: string;
  label: string;
  /** [时间, 值]；值为 null 时断线，断开处画斜纹 */
  pts: Pt[];
}

/** 一条参考线：label 缺省为「name v」 */
export interface LineLimit {
  v: number;
  label?: string;
  /** 读屏名，缺省「上限」 */
  name?: string;
  /** 色调：warning 缺电橙，danger 深墨（图表不用红）；不给是墨色 */
  tone?: 'warning' | 'danger';
}

/** 多序列时间折线：墨色阶；只标端点和极值；limit 画上限虚线并直接标注。 */
export interface LineChartProps extends ChartCommonProps {
  series: LineSeries[];
  t0?: number;
  t1?: number;
  yMin?: number;
  yMax?: number;
  /** 高，默认 120 */
  h?: number;
  /** 宽；不给就随父容器 */
  w?: number;
  fmtY?: (v: number | null) => string;
  fmtT?: (t: number) => string;
  /** 给第一条序列铺底 */
  area?: boolean;
  /** 参考线（上限、注意线），一条或多条 */
  limit?: LineLimit | readonly LineLimit[];
}

export function LineChart({ series: raw, t0, t1, yMin, yMax, h = 120, w, fmtY = fmtN, fmtT, area, label: given, st = 'ok', empty, stoppedAt, onRetry, limit }: LineChartProps) {
  const { t } = useTranslation('charts');
  const label = given ?? t('line.label');
  const c = useChart(w);
  const uid = useSvgId();
  const [hv, setHv] = useState<number | null>(null);
  const W = c.W;
  const series = useMemo(() => (t0 == null && t1 == null ? raw : raw.map((x) => ({ ...x, pts: x.pts.filter((p) => p[0] >= (t0 ?? -Infinity) && p[0] <= (t1 ?? Infinity)) }))), [raw, t0, t1]);
  // Hovering re-renders on every pointer move; everything drawn from the data is kept until the data or the size changes.
  const d = useMemo(() => {
    const limits: readonly LineLimit[] = limit == null ? [] : 'v' in limit ? [limit] : limit;
    const all = series.flatMap((x) => x.pts.filter((p): p is [number, number] => p[1] != null));
    const none = !all.length;
    if (none) all.push([t0 ?? 0, 0], [t1 ?? 1, 1]);
    const a = t0 ?? Math.min(...all.map((p) => p[0]));
    const b = t1 ?? Math.max(...all.map((p) => p[0]));
    const lo = yMin ?? Math.min(...all.map((p) => p[1]), ...limits.map((l) => l.v));
    const hi = yMax ?? Math.max(...all.map((p) => p[1]), ...limits.map((l) => l.v));
    const narrow = W < 260;
    const L = narrow ? 6 : 34;
    const R = narrow ? 6 : 36;
    const T = 8;
    const B = 20;
    const PW = Math.max(10, W - L - R);
    const PH = Math.max(10, h - T - B);
    const X = (t: number) => L + ((t - a) / (b - a || 1)) * PW;
    const Y = (v: number) => T + (1 - (v - lo) / (hi - lo || 1)) * PH;
    const cols = seriesColors(series);
    const pathOf = (pts: Pt[]) => linePath(pts.map((p) => p[1]), (i) => X(pts[i]![0]), Y);
    const lastP = (x: LineSeries) => [...x.pts].reverse().find((p): p is [number, number] => p[1] != null);
    const fT = fmtT ?? (b - a <= 15 * 60e3 ? (t: number) => formatClock(t, { seconds: true }) : formatClock);
    const byT = series.map((x) => new Map(x.pts.map((p) => [p[0], p[1]])));
    const valAt = (i: number, t: number) => byT[i]?.get(t) ?? null;
    // Hover snaps to the nearest time where any series has a value; every series is read at that one time.
    const hoverTs = [...new Set(series.flatMap((x) => x.pts.filter((p) => p[1] != null).map((p) => p[0])))];
    const aria = t('line.aria', {
      label,
      series: `${series
        .map((x) => {
          const vs = x.pts.map((p) => p[1]).filter((v): v is number => v != null);
          return t('line.stats', { label: x.label, last: fmtY(lastP(x)?.[1] ?? null), max: fmtY(vs.length ? Math.max(...vs) : null), min: fmtY(vs.length ? Math.min(...vs) : null) });
        })
        .join(t('sep.group'))}${limits.map((l) => `${t('sep.group')}${l.name ?? t('line.limit')} ${fmtY(l.v)}`).join('')}`,
    });
    const base = Y(clamp(0, lo, hi));
    const gaps: Array<[number, number]> = [];
    for (const x of series) {
      let prev: Pt | null = null;
      let open = false;
      for (const p of x.pts) {
        if (p[1] == null) {
          if (prev) open = true;
        } else {
          if (open && prev) gaps.push([prev[0], p[0]]);
          open = false;
          prev = p;
        }
      }
    }
    const ends = series
      .slice(0, 3)
      .flatMap((x, i) => {
        const p = lastP(x);
        return p ? [{ i, x: X(p[0]), y: Y(p[1]), v: p[1], s: x, ly: 0 }] : [];
      })
      .sort((p, q) => p.y - q.y);
    // Labels of values beyond yMin..yMax stop at the plot edge, as their lines do.
    ends.forEach((e, j) => (e.ly = Math.max(clamp(e.y, T, T + PH), j ? ends[j - 1]!.ly + 11 : -Infinity)));
    const ks = series[0];
    const kv = ks ? ks.pts.filter((p): p is [number, number] => p[1] != null) : [];
    const peak = kv.length > 2 ? kv.reduce((m, p) => (p[1] > m[1] ? p : m), kv[0]!) : null;
    const kl = ks && lastP(ks);
    const showPeak = peak && kl && peak[0] !== kl[0] && Math.abs(X(peak[0]) - X(kl[0])) > 24 && X(peak[0]) > L + 24 ? peak : null;
    const yt = niceTicks(lo, hi, Math.max(2, Math.min(4, Math.floor(PH / 26))) + 1);
    const foot = series.length > 1 && (
      <div className={s.lg}>
        {series.map((x, i) => (
          <span key={x.id}>
            <i className={s.ln} style={{ background: cols[i] }} />
            {x.label} <span className={s.num}>{fmtY(lastP(x)?.[1] ?? null)}</span>
          </span>
        ))}
      </div>
    );
    const table = () => {
      const allTs = [...new Set(series.flatMap((x) => x.pts.map((p) => p[0])))].sort((p, q) => p - q);
      return { cols: [t('table.time'), ...series.map((x) => x.label)], rows: allTs.map((t) => [fT(t), ...series.map((_, i) => { const v = valAt(i, t); return v != null ? fmtY(v) : '—'; })]) };
    };
    const runs: Array<Array<[number, number]>> = [[]];
    for (const p of ks?.pts ?? []) {
      if (p[1] == null) runs.push([]);
      else runs[runs.length - 1]!.push([p[0], p[1]]);
    }
    const areaD = runs
      .filter((r) => r.length > 1)
      .map((r) => `${pathOf(r)}L${X(r.at(-1)![0]).toFixed(1)} ${base}L${X(r[0]![0]).toFixed(1)} ${base}Z`)
      .join('');
    const paths = series.map((x) => pathOf(x.pts));
    return { limits, none, a, b, narrow, L, T, PW, PH, X, Y, cols, fT, valAt, hoverTs, aria, gaps, ends, showPeak, yt, foot, table, areaD, paths };
  }, [series, limit, t0, t1, yMin, yMax, W, h, fmtY, fmtT, label, t]);
  const { limits, a, b, narrow, L, T, PW, PH, X, Y, cols, fT, valAt, hoverTs, showPeak } = d;
  if (d.none && st === 'ok') st = 'empty';
  const move = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = a + (clamp(((e.clientX - r.left) * W) / (r.width || W) - L, 0, PW) / PW) * (b - a);
    const tt = hoverTs.reduce<number | null>((best, q) => (best == null || Math.abs(q - t) < Math.abs(best - t) ? q : best), null) ?? t;
    setHv(tt);
    c.show(e, [fT(tt), ...series.slice(0, 3).map((x, i) => `${x.label}  ${fmtY(valAt(i, tt))}`)].join('\n'));
  };
  const clip = `${uid}c`;
  return (
    <ChartBox name="LineChart" c={c} w={w} h={h} st={st} empty={empty} stoppedAt={stoppedAt} onRetry={onRetry} label={label} foot={d.foot} table={d.table}>
      <svg width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={d.aria} onMouseMove={move} onMouseLeave={() => setHv(null)}>
        <Hatch id={uid} />
        {/* Values outside yMin..yMax stop at the plot edge; the margin keeps in-range strokes and dots whole. */}
        <clipPath id={clip}>
          <rect x={L - 5} y={T - 5} width={PW + 10} height={PH + 10} />
        </clipPath>
        {d.yt.map((v) => (
          <g key={`y${v}`}>
            <line x1={L} x2={L + PW} y1={Y(v)} y2={Y(v)} className={s.grid} />
            {!narrow && (
              <text x={L - 6} y={Y(v) + 4} textAnchor="end" className={zh(fmtY(v))}>
                {fmtY(v)}
              </text>
            )}
          </g>
        ))}
        {d.gaps.map((g, i) => (
          <rect key={`g${i}`} x={X(g[0])} width={Math.max(1, X(g[1]) - X(g[0]))} y={T} height={PH} fill={`url(#${uid})`} />
        ))}
        <line x1={L} x2={L + PW} y1={T + PH} y2={T + PH} className={s.ax} />
        <SvgRuler t0={a} t1={b} X={X} y={T + PH} PW={PW} fmtT={fmtT} />
        {limits.map((l, i) => {
          const limT = l.label ?? `${l.name ?? t('line.limit')} ${fmtY(l.v)}`;
          return (
            <g key={`l${i}`} data-limit={l.tone ?? ''} className={l.tone && s[l.tone]}>
              <line x1={L} x2={L + PW} y1={Y(l.v)} y2={Y(l.v)} className={s.lim} />
              <text x={L + 4} y={Y(l.v) - 4} className={zh(limT, s.limT, s.halo)}>
                {limT}
              </text>
            </g>
          );
        })}
        <g clipPath={`url(#${clip})`}>
          {area && d.areaD && <path d={d.areaD} fill={cols[0]} opacity=".1" />}
          {series.map((x, i) => (
            <path key={x.id} d={d.paths[i]} fill="none" stroke={cols[i]} strokeWidth={i === 0 ? 2 : 1.5} strokeLinejoin="miter" strokeLinecap="square" data-series={x.id} />
          ))}
        </g>
        {d.ends.map((e) => (
          <g key={`d${e.s.id}`}>
            <circle cx={e.x} cy={e.y} r={e.i === 0 ? 3 : 2.25} fill={cols[e.i]} clipPath={`url(#${clip})`} />
            {!narrow && (
              <text x={e.x + 6} y={e.ly + 4} className={cx(s.end, e.i === 0 && s.key)}>
                {fmtY(e.v)}
              </text>
            )}
          </g>
        ))}
        {showPeak && (
          <g>
            <circle cx={X(showPeak[0])} cy={Y(showPeak[1])} r="2.25" fill="none" stroke={cols[0]} strokeWidth="1.25" clipPath={`url(#${clip})`} />
            <text x={X(showPeak[0])} y={clamp(Y(showPeak[1]), T, T + PH) - 6} textAnchor="middle" className={s.ext}>
              {fmtY(showPeak[1])}
            </text>
          </g>
        )}
        {hv != null && (
          <g>
            <line x1={X(hv)} x2={X(hv)} y1={T} y2={T + PH} className={s.hair} />
            {series.map((x, i) => {
              const v = valAt(i, hv);
              return v != null && <circle key={`h${x.id}`} cx={X(hv)} cy={Y(v)} r="3.5" fill="var(--v3-bg)" stroke={cols[i]} strokeWidth="1.5" clipPath={`url(#${clip})`} />;
            })}
          </g>
        )}
      </svg>
    </ChartBox>
  );
}

/** Time ruler along the bottom of an SVG plot. */
function SvgRuler({ t0, t1, X, y, PW, fmtT }: { t0: number; t1: number; X: (t: number) => number; y: number; PW: number; fmtT?: (t: number) => string }) {
  const r = rulerTicks(t0, t1, PW);
  const f = fmtT ?? r.fmt;
  return (
    <g>
      {r.shorts.map((t) => (
        <line key={`s${t}`} x1={X(t)} x2={X(t)} y1={y} y2={y + 3} className={s.ax} />
      ))}
      {r.longs.map((t) => (
        <g key={`l${t}`}>
          <line x1={X(t)} x2={X(t)} y1={y} y2={y + 6} className={s.ax} />
          {r.lab(t) && (
            <text x={X(t) + 3} y={y + 15} className={zh(f(t))}>
              {f(t)}
            </text>
          )}
        </g>
      ))}
    </g>
  );
}
