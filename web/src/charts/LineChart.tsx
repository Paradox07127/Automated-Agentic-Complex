import { useId, useMemo, useState, type MouseEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { formatClock } from '../../../protocol/ui-bridge/time.mts';
import { clamp } from '../../../protocol/ui-bridge/values.mts';
import { niceTicks, rulerTicks } from './scale';
import { useWidth } from './useWidth';
import s from './LineChart.module.css';

/** Epoch ms, then the reading. A missing reading breaks the line. */
export type Pt = [number, number | null];
type Full = [number, number];

interface LineChartProps {
  label: string;
  metric: string;
  points: Pt[];
  fmtY: (v: number) => string;
  limits: readonly { v: number; label: string; name: string; tone: 'warning' | 'danger' }[];
  stale: boolean;
  empty: string;
}

/** In px, leaving room for the time scale below the plot. */
const H = 72, T = 8, PH = H - T - 20;
const INK = 'var(--ef-text-1)';
const fmtT = (at: number) => formatClock(at, { seconds: true });
const zh = (text: string) => (/[^\x00-\x7F]/.test(text) ? s.zh : undefined);

function paths(points: Pt[], X: (t: number) => number, Y: (v: number) => number) {
  const gaps: Full[] = [];
  let line = '', area = '', run = '';
  let start = 0;
  let previous: number | undefined;
  for (let i = 0; i < points.length; i++) {
    const [at, v] = points[i]!;
    if (v == null) continue;
    if (!run) {
      if (previous != null) gaps.push([previous, at]);
      start = i;
    }
    const x = X(at).toFixed(1);
    run += `${run ? 'L' : 'M'}${x} ${Y(v).toFixed(1)}`;
    if (points[i + 1]?.[1] != null) continue;
    // A square cap makes even one isolated reading visible.
    line += start === i ? `${run}h0` : run;
    if (start !== i) area += `${run}L${x} ${T + PH}L${X(points[start]![0]).toFixed(1)} ${T + PH}Z`;
    run = '';
    previous = at;
  }
  return { line, area, gaps };
}

export function LineChart({ points, metric, fmtY, label, stale, empty, limits }: LineChartProps) {
  const { t } = useTranslation(['charts', 'common']);
  const [ref, W] = useWidth();
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [hover, setHover] = useState<Full | null>(null);
  const uid = `v3${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const clip = `url(#${uid}c)`;
  const d = useMemo(() => {
    const full = points.filter((p): p is Full => p[1] != null);
    if (full.length < 2) return null;
    const t0 = points[0]![0], t1 = points.at(-1)![0];
    const last = full.at(-1)!;
    const peak = full.reduce((m, p) => p[1] > m[1] ? p : m);
    const low = full.reduce((m, p) => Math.min(m, p[1]), Infinity);
    const max = Math.max(...limits.map((l) => l.v * 1.15), peak[1] * 1.05);
    const yt = niceTicks(max);
    const narrow = W < 260;
    // Room for a number with its unit at up to 8 px per character and a 6 px gap.
    const room = Math.max(...yt.map((v) => fmtY(v).length * 8 + 6));
    const L = narrow ? 6 : Math.max(34, room);
    const right = narrow ? 6 : L + 2;
    const PW = Math.max(10, W - L - right);
    const X = (at: number) => L + ((at - t0) / (t1 - t0 || 1)) * PW;
    const Y = (v: number) => T + (1 - v / max) * PH;
    const aria = t('line.aria', {
      label,
      series: [
        t('line.stats', { label: metric, last: fmtY(last[1]), max: fmtY(peak[1]), min: fmtY(low) }),
        ...limits.map((l) => `${l.name} ${fmtY(l.v)}`),
      ].join(t('sep.group')),
    });
    return {
      ...paths(points, X, Y), full, last, t0, t1, narrow, L, PW, X, Y, aria,
      yt, ruler: rulerTicks(t0, t1, W, narrow, X),
      showPeak: full.length > 2 && X(last[0]) - X(peak[0]) > 24 && X(peak[0]) > L + 24 ? peak : null,
    };
  }, [points, metric, limits, W, fmtY, label, t]);
  if (!d) return (
    <div ref={ref} data-stub="LineChart" data-empty="" className={s.box}>
      <p className={s.empty}>
        <svg className={s.glyph} width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
          <circle cx="5" cy="5" r="2" fill="currentColor" />
        </svg>
        {empty}
      </p>
    </div>
  );
  const { narrow, L, PW, X, Y, t0, t1, last, showPeak, ruler } = d;
  const move = (e: MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const at = t0 + (clamp(((e.clientX - r.left) * W) / (r.width || W) - L, 0, PW) / PW) * (t1 - t0);
    const near = d.full.reduce((best, p) => Math.abs(p[0] - at) < Math.abs(best[0] - at) ? p : best);
    const box = ref.current!.getBoundingClientRect();
    setHover(near);
    setTip({ x: clamp(e.clientX - box.left, 90, Math.max(90, W - 90)), y: e.clientY - box.top, text: `${fmtT(near[0])}\n${metric}  ${fmtY(near[1])}` });
  };
  return (
    <div ref={ref} data-stub="LineChart" className={s.box} onMouseLeave={() => setTip(null)}>
      {stale && (
        <p role="status" className={s.offline}>
          <svg className={s.glyph} width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
          <span>
            {t('common:status.disconnected')}
            {' │ '}
            <Trans t={t} i18nKey="state.dataAt" values={{ time: formatClock(t1) }} components={{ num: <span className={s.num} /> }} />
          </span>
        </p>
      )}
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={d.aria} onMouseMove={move} onMouseLeave={() => setHover(null)}>
        <defs>
          <pattern id={uid} width="6.5" height="6.5" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
            <rect width="1.5" height="6.5" className={s.hatchP} />
          </pattern>
        </defs>
        <clipPath id={`${uid}c`}>
          <rect x={L - 5} y={T - 5} width={PW + 10} height={PH + 10} />
        </clipPath>
        {d.yt.map((v) => (
          <g key={v}>
            <line x1={L} x2={L + PW} y1={Y(v)} y2={Y(v)} className={s.grid} />
            {!narrow && <text x={L - 6} y={Y(v) + 4} textAnchor="end">{fmtY(v)}</text>}
          </g>
        ))}
        {d.gaps.map(([a, b], i) => (
          <rect key={i} x={X(a)} width={Math.max(1, X(b) - X(a))} y={T} height={PH} fill={`url(#${uid})`} />
        ))}
        <line x1={L} x2={L + PW} y1={T + PH} y2={T + PH} className={s.ax} />
        <g>
          {ruler.shorts.map((at) => <line key={at} x1={X(at)} x2={X(at)} y1={T + PH} y2={T + PH + 3} className={s.ax} />)}
          {ruler.longs.map((at) => <line key={at} x1={X(at)} x2={X(at)} y1={T + PH} y2={T + PH + 6} className={s.ax} />)}
          {ruler.labels.map(({ at, x }) => <text key={`label-${at}`} x={x} y={T + PH + 15}>{fmtT(at)}</text>)}
        </g>
        {limits.map((l) => (
          <g key={l.v} data-limit={l.tone} className={s[l.tone]}>
            <line x1={L} x2={L + PW} y1={Y(l.v)} y2={Y(l.v)} className={s.lim} />
            <text x={L + 4} y={Y(l.v) - 4} className={`${zh(l.label) ?? ''} ${s.limT} ${s.halo}`}>{l.label}</text>
          </g>
        ))}
        <g clipPath={clip}>
          {d.area && <path d={d.area} fill={INK} opacity=".1" />}
          <path d={d.line} fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="miter" strokeLinecap="square" />
          <circle cx={X(last[0])} cy={Y(last[1])} r="3" fill={INK} />
        </g>
        {!narrow && <text x={X(last[0]) + 6} y={clamp(Y(last[1]), T, T + PH) + 4} className={s.end}>{fmtY(last[1])}</text>}
        {showPeak && (
          <g>
            <circle cx={X(showPeak[0])} cy={Y(showPeak[1])} r="2.25" fill="none" stroke={INK} strokeWidth="1.25" clipPath={clip} />
            <text x={X(showPeak[0])} y={clamp(Y(showPeak[1]), T, T + PH) - 6} textAnchor="middle" className={s.ext}>{fmtY(showPeak[1])}</text>
          </g>
        )}
        {hover && (
          <g>
            <line x1={X(hover[0])} x2={X(hover[0])} y1={T} y2={T + PH} className={s.hair} />
            <circle cx={X(hover[0])} cy={Y(hover[1])} r="3.5" fill="var(--ef-base)" stroke={INK} strokeWidth="1.5" clipPath={clip} />
          </g>
        )}
      </svg>
      {tip && (
        <div className={s.tip} role="tooltip" style={{ left: tip.x, top: tip.y }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}
