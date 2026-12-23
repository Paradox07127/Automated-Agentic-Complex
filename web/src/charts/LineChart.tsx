import { useId, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../i18n';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import { ChartState, type ChartStateProps } from './ChartState';
import { linePath, niceTicks, rulerTicks } from './scale';
import { useWidth } from './useWidth';
import s from './LineChart.module.css';

export type Pt = [number, number | null];
type Full = [number, number];

export interface LineSeries {
  id: string;
  label: string;
  pts: Pt[];
}

interface LineLimit {
  v: number;
  label: string;
  name: string;
  tone?: 'warning' | 'danger';
}

export interface LineChartProps {
  label: string;
  series: LineSeries[];
  t0: number;
  t1: number;
  yMin: number;
  yMax: number;
  /** px */
  h: number;
  fmtY: (v: number | null) => string;
  fmtT: (t: number) => string;
  area?: boolean;
  limits: readonly LineLimit[];
  st: ChartStateProps['state'];
  empty: ReactNode;
  /** 断开时，旧数据的时间（epoch ms） */
  stoppedAt?: number;
}

const INK = ['var(--v3-ink-1)', 'var(--v3-ink-2)'];
const known = (p: Pt): p is Full => p[1] != null;
/** Chinese SVG text is set in its own font. */
const zh = (text: string) => (/[^\x00-\x7F]/.test(text) ? s.zh : undefined);

export function LineChart({ series: raw, t0, t1, yMin, yMax, h, fmtY, fmtT, area, label, st: asked, empty, stoppedAt, limits }: LineChartProps) {
  const { t } = useTranslation('charts');
  const [ref, W] = useWidth<HTMLDivElement>(480);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [asTable, setAsTable] = useState(false);
  const [hv, setHv] = useState<number | null>(null);
  // Valid inside `url(#…)`.
  const uid = `v3${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const clip = `${uid}c`;
  const series = useMemo(() => raw.map((x) => ({ ...x, pts: x.pts.filter((p) => p[0] >= t0 && p[0] <= t1) })), [raw, t0, t1]);
  // Hovering re-renders on every pointer move; everything drawn from the data is kept until the data or the size changes.
  const d = useMemo(() => {
    const narrow = W < 260;
    const L = narrow ? 6 : 34;
    const T = 8;
    const PW = Math.max(10, W - L - (narrow ? 6 : 36));
    const PH = Math.max(10, h - T - 20);
    const X = (at: number) => L + ((at - t0) / (t1 - t0 || 1)) * PW;
    const Y = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * PH;
    const pathOf = (pts: Pt[]) => linePath(pts.map((p) => p[1]), (i) => X(pts[i]![0]), Y);
    const full = series.map((x) => x.pts.filter(known));
    const last = full.map((pts) => pts.at(-1));
    const byT = series.map((x) => new Map(x.pts));
    const valAt = (i: number, at: number) => byT[i]!.get(at) ?? null;
    const aria = t('line.aria', {
      label,
      series: [
        ...series.map((x, i) => {
          const vs = full[i]!.map((p) => p[1]);
          return t('line.stats', { label: x.label, last: fmtY(vs.at(-1) ?? null), max: fmtY(vs.length ? Math.max(...vs) : null), min: fmtY(vs.length ? Math.min(...vs) : null) });
        }),
        ...limits.map((l) => `${l.name} ${fmtY(l.v)}`),
      ].join(t('sep.group')),
    });
    const gaps = series.flatMap((x, i) => {
      const at = new Map(x.pts.map((p, k) => [p[0], k]));
      return full[i]!.flatMap((p, k): Full[] => {
        const next = full[i]![k + 1];
        return next && at.get(next[0])! - at.get(p[0])! > 1 ? [[p[0], next[0]]] : [];
      });
    });
    const ends = last.flatMap((p, i) => (p ? [{ i, x: X(p[0]), y: Y(p[1]), v: p[1], ly: 0 }] : [])).sort((p, q) => p.y - q.y);
    // Labels of values beyond yMin..yMax stop at the plot edge, as their lines do; two labels stay 11 px apart.
    ends.forEach((e, j) => (e.ly = Math.max(clamp(e.y, T, T + PH), j ? ends[j - 1]!.ly + 11 : -Infinity)));
    const first = full[0] ?? [];
    const peak = first.length > 2 ? first.reduce((m, p) => (p[1] > m[1] ? p : m)) : null;
    const showPeak = peak && X(last[0]![0]) - X(peak[0]) > 24 && X(peak[0]) > L + 24 ? peak : null;
    const base = Y(clamp(0, yMin, yMax));
    const runs: Full[][] = [[]];
    for (const p of area ? (series[0]?.pts ?? []) : []) {
      if (known(p)) runs.at(-1)!.push(p);
      else runs.push([]);
    }
    return {
      narrow, L, T, PW, PH, X, Y, valAt, aria, gaps, ends, showPeak, last,
      none: full.every((pts) => !pts.length),
      // Hover snaps to the nearest time where any series has a value; every series is read at that one time.
      hoverTs: [...new Set(full.flatMap((pts) => pts.map((p) => p[0])))],
      yt: niceTicks(yMin, yMax, clamp(Math.floor(PH / 26), 2, 4) + 1),
      areaD: runs
        .filter((r) => r.length > 1)
        .map((r) => `${pathOf(r)}L${X(r.at(-1)![0]).toFixed(1)} ${base}L${X(r[0]![0]).toFixed(1)} ${base}Z`)
        .join(''),
      paths: series.map((x) => pathOf(x.pts)),
    };
  }, [series, limits, area, t0, t1, yMin, yMax, W, h, fmtY, label, t]);
  const { narrow, L, T, PW, PH, X, Y, valAt, showPeak } = d;
  const st = d.none && asked === 'ok' ? 'empty' : asked;
  const drawn = st !== 'empty';
  const move = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const at = t0 + (clamp(((e.clientX - r.left) * W) / (r.width || W) - L, 0, PW) / PW) * (t1 - t0);
    const near = d.hoverTs.reduce<number | null>((best, q) => (best == null || Math.abs(q - at) < Math.abs(best - at) ? q : best), null) ?? at;
    const box = ref.current!.getBoundingClientRect();
    setHv(near);
    setTip({ x: clamp(e.clientX - box.left, 90, Math.max(90, W - 90)), y: e.clientY - box.top, text: [fmtT(near), ...series.map((x, i) => `${x.label}  ${fmtY(valAt(i, near))}`)].join('\n') });
  };
  const toggle = asTable ? t('table.viewChart') : t('table.viewTable');
  return (
    <div ref={ref} data-stub="LineChart" data-empty={!drawn || undefined} data-table={(asTable && drawn) || undefined} className={s.box} onMouseLeave={() => setTip(null)}>
      {drawn && (
        <button
          type="button"
          className={s.tableIcon}
          aria-pressed={asTable}
          aria-label={toggle}
          title={toggle}
          data-table-toggle=""
          onClick={() => {
            setAsTable(!asTable);
            setTip(null);
          }}
        >
          <svg width={14} height={14} viewBox="0 0 14 14" aria-hidden="true">
            <path d={asTable ? 'M2 12V7h2.5v5zM5.75 12V2h2.5v10zM9.5 12V5H12v7z' : 'M1.5 2.5h11v2h-11zM1.5 6h11v2h-11zM1.5 9.5h11v2h-11z'} fill="currentColor" />
          </svg>
        </button>
      )}
      <ChartState state={st} emptyText={empty} stoppedAt={stoppedAt}>
        {asTable ? (
          <div className={s.tableWrap}>
            <table className={s.table} data-chart-table="">
              <caption className={s.srOnly}>{label}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('table.time')}</th>
                  {series.map((x) => (
                    <th key={x.id} scope="col" className={s.right}>
                      {x.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...new Set(series.flatMap((x) => x.pts.map((p) => p[0])))].sort((p, q) => p - q).map((at) => (
                  <tr key={at}>
                    <td>{fmtT(at)}</td>
                    {series.map((x, i) => {
                      const v = valAt(i, at);
                      return (
                        <td key={x.id} className={s.right}>
                          {v == null ? '—' : fmtY(v)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <svg width={W} height={h} viewBox={`0 0 ${W} ${h}`} role="img" aria-label={d.aria} onMouseMove={move} onMouseLeave={() => setHv(null)}>
            <defs>
              <pattern id={uid} width="6.5" height="6.5" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
                <rect width="1.5" height="6.5" className={s.hatchP} />
              </pattern>
            </defs>
            {/* Values outside yMin..yMax stop at the plot edge; the margin keeps in-range strokes and dots whole. */}
            <clipPath id={clip}>
              <rect x={L - 5} y={T - 5} width={PW + 10} height={PH + 10} />
            </clipPath>
            {d.yt.map((v) => (
              <g key={v}>
                <line x1={L} x2={L + PW} y1={Y(v)} y2={Y(v)} className={s.grid} />
                {!narrow && (
                  <text x={L - 6} y={Y(v) + 4} textAnchor="end" className={zh(fmtY(v))}>
                    {fmtY(v)}
                  </text>
                )}
              </g>
            ))}
            {d.gaps.map((g, i) => (
              <rect key={i} x={X(g[0])} width={Math.max(1, X(g[1]) - X(g[0]))} y={T} height={PH} fill={`url(#${uid})`} />
            ))}
            <line x1={L} x2={L + PW} y1={T + PH} y2={T + PH} className={s.ax} />
            <Ruler t0={t0} t1={t1} X={X} y={T + PH} PW={PW} fmtT={fmtT} />
            {limits.map((l) => (
              <g key={l.v} data-limit={l.tone ?? ''} className={l.tone && s[l.tone]}>
                <line x1={L} x2={L + PW} y1={Y(l.v)} y2={Y(l.v)} className={s.lim} />
                <text x={L + 4} y={Y(l.v) - 4} className={`${zh(l.label) ?? ''} ${s.limT} ${s.halo}`}>
                  {l.label}
                </text>
              </g>
            ))}
            <g clipPath={`url(#${clip})`}>
              {d.areaD && <path d={d.areaD} fill={INK[0]} opacity=".1" />}
              {series.map((x, i) => (
                <path key={x.id} d={d.paths[i]} fill="none" stroke={INK[i]} strokeWidth={i === 0 ? 2 : 1.5} strokeLinejoin="miter" strokeLinecap="square" data-series={x.id} />
              ))}
            </g>
            {d.ends.map((e) => (
              <g key={e.i}>
                <circle cx={e.x} cy={e.y} r={e.i === 0 ? 3 : 2.25} fill={INK[e.i]} clipPath={`url(#${clip})`} />
                {!narrow && (
                  <text x={e.x + 6} y={e.ly + 4} className={e.i === 0 ? `${s.end} ${s.key}` : s.end}>
                    {fmtY(e.v)}
                  </text>
                )}
              </g>
            ))}
            {showPeak && (
              <g>
                <circle cx={X(showPeak[0])} cy={Y(showPeak[1])} r="2.25" fill="none" stroke={INK[0]} strokeWidth="1.25" clipPath={`url(#${clip})`} />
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
                  return v != null && <circle key={x.id} cx={X(hv)} cy={Y(v)} r="3.5" fill="var(--v3-bg)" stroke={INK[i]} strokeWidth="1.5" clipPath={`url(#${clip})`} />;
                })}
              </g>
            )}
          </svg>
        )}
      </ChartState>
      {drawn && !asTable && series.length > 1 && (
        <div className={s.lg}>
          {series.map((x, i) => (
            <span key={x.id}>
              <i style={{ background: INK[i] }} />
              {x.label} <span className={s.num}>{fmtY(d.last[i]?.[1] ?? null)}</span>
            </span>
          ))}
        </div>
      )}
      {tip && drawn && !asTable && (
        <div className={s.tip} role="tooltip" style={{ left: tip.x, top: tip.y }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}

function Ruler({ t0, t1, X, y, PW, fmtT }: { t0: number; t1: number; X: (t: number) => number; y: number; PW: number; fmtT: (t: number) => string }) {
  const r = rulerTicks(t0, t1, PW);
  return (
    <g>
      {r.shorts.map((t) => (
        <line key={t} x1={X(t)} x2={X(t)} y1={y} y2={y + 3} className={s.ax} />
      ))}
      {r.longs.map((t) => (
        <g key={t}>
          <line x1={X(t)} x2={X(t)} y1={y} y2={y + 6} className={s.ax} />
          {r.lab(t) && (
            <text x={X(t) + 3} y={y + 15} className={zh(fmtT(t))}>
              {fmtT(t)}
            </text>
          )}
        </g>
      ))}
    </g>
  );
}
