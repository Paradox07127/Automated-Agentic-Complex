import { useTranslation } from 'react-i18next';
import { formatMs, type Turn } from '../../domain';
import { pad2 } from '../../../../protocol/ui-bridge/time.mts';
import { HOUR } from '../../domain/units';
import { SecHead } from '../../ui';
import { GameFrame, GameSeg } from '../../ui/game';
import { median } from '../pipeline/model';
import styles from './Flow.module.css';

interface HourBucket {
  at: number;
  n: number;
  /** Turns that succeeded; interrupted, blocked and running ones are in `n` only. */
  ok: number;
  fail: number;
  /** Median duration of the bucket's successful turns; null when it had none. */
  p50: number | null;
  /** turn_id of the bucket's earliest turn; null when it had none. */
  first: string | null;
}

/** 24 hourly or 7 daily buckets ending at `end`. */
export function bucketsOf(turns: readonly Turn[], range: '24h' | '7d', end: number): HourBucket[] {
  const week = range === '7d';
  const d = new Date(end);
  // The hour by subtraction: setMinutes in the hour a fall-back repeats lands on its first run.
  const top = week ? new Date(d.getFullYear(), d.getMonth(), d.getDate()) : new Date(end - (d.getMinutes() * 60_000 + d.getSeconds() * 1000 + d.getMilliseconds()));
  // `k` buckets before the last one, by the local calendar: a day across a daylight-saving change is 23 or 25 hours.
  const startOf = (k: number) => (week ? new Date(top.getFullYear(), top.getMonth(), top.getDate() - k).getTime() : top.getTime() - k * HOUR);
  const len = week ? 7 : 24;
  return Array.from({ length: len }, (_, i) => {
    const at = startOf(len - 1 - i);
    const next = startOf(len - 2 - i);
    const own = turns.filter((t) => t.started_at >= at && t.started_at < next);
    const first = own.reduce<Turn | null>((a, t) => (a && a.started_at <= t.started_at ? a : t), null);
    const ok = own.filter((t) => t.result === 'ok');
    return { at, n: own.length, ok: ok.length, fail: own.filter((t) => t.result === 'failed').length, p50: median(ok.map((t) => t.duration_ms).filter((d) => d > 0)), first: first?.turn_id ?? null };
  });
}

interface HourBarsProps {
  buckets: HourBucket[];
  range: '24h' | '7d';
  onRange: (r: '24h' | '7d') => void;
  /** A bar with turns was clicked: its earliest turn's turn_id, to open in 对话轮次. */
  onPick: (turn: string) => void;
  /** The read hit its row limit, so older buckets are short. */
  truncated: boolean;
}

/** 近 24 小时 / 近 7 天: one bar a bucket, grey for done and red for failed; the yellow line is the bucket's p50. */
export function HourBars({ buckets, range, onRange, onPick, truncated }: HourBarsProps) {
  const { t } = useTranslation('diag');
  const mx = Math.max(1, ...buckets.map((b) => b.n));
  const pmax = Math.max(1, ...buckets.map((b) => b.p50 ?? 0));
  const w = 100 / buckets.length;
  const week = range === '7d';
  const name = (b: HourBucket) => (week ? `${new Date(b.at).getMonth() + 1}/${new Date(b.at).getDate()}` : t('hours.hour', { hour: pad2(new Date(b.at).getHours()) }));
  const span = week ? t('hours.last7d') : t('hours.last24h');
  let pen = false;
  const line = buckets
    .map((b, i) => {
      if (b.p50 == null) return ((pen = false), '');
      const seg = `${pen ? 'L' : 'M'}${((i + 0.5) * w * 10).toFixed(1)} ${(100 - (b.p50 / pmax) * 100).toFixed(1)}`;
      pen = true;
      return seg;
    })
    .join('');
  const ticks = range === '7d' ? [0, 2, 4, 6] : [0, 6, 12, 18, 23];
  return (
    <section className={styles.col} aria-label={span}>
      <SecHead
        title={span}
        info={`${week ? t('hours.infoDay') : t('hours.infoHour')}${truncated ? t('hours.truncated') : ''}`}
        right={
          <GameSeg
            label={t('hours.range')}
            size="sm"
            value={range}
            options={[
              { value: '24h', label: '24 h' },
              { value: '7d', label: t('hours.days7') },
            ]}
            onChange={(v) => onRange(v === '7d' ? '7d' : '24h')}
          />
        }
      />
      <GameFrame variant="chart" title={week ? t('hours.titleDay') : t('hours.titleHour')} micro={week ? 'TURNS DAILY' : 'TURNS HOURLY'} label={t('hours.bars')}>
        <div className={styles.hours}>
          {buckets.map((b, i) => (
            <button
              key={b.at}
              type="button"
              className={styles.hb}
              style={{ left: `calc(${i * w}% + 1px)`, width: `calc(${w}% - 3px)` }}
              title={`${t('hours.barTitle', { name: name(b), count: b.n, fails: b.fail })}${b.p50 != null ? ` │ p50 ${formatMs(b.p50)}` : ''}`}
              aria-label={t('hours.barAria', { name: name(b), count: b.n, fails: b.fail })}
              disabled={b.first == null}
              onClick={() => b.first != null && onPick(b.first)}
            >
              <i style={{ height: `${(b.ok / mx) * 100}%` }} />
              {b.fail > 0 && <i data-f="" style={{ height: `${(b.fail / mx) * 100}%` }} />}
            </button>
          ))}
          <svg className={styles.p50} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            <path d={line} vectorEffect="non-scaling-stroke" />
          </svg>
          <span className={styles.yl} style={{ top: 0 }} aria-hidden="true">
            {mx}
          </span>
          <span className={styles.yl} style={{ top: '100%' }} aria-hidden="true">
            0
          </span>
        </div>
        <div className={styles.ax} aria-hidden="true">
          {ticks.map((i) => {
            const b = buckets[i];
            return b ? (
              <span key={i} style={{ left: `${(i + 0.5) * w}%` }}>
                {name(b)}
              </span>
            ) : null;
          })}
        </div>
      </GameFrame>
    </section>
  );
}
