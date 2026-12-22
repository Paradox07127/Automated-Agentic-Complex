import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { MINUTE } from '../../domain/units';
import { LineChart, type Pt } from '../../charts';
import { Btn, Icon, type IconName } from '../../ui';
import { ErrorNotice } from '../../features/error';
import { LoadBar, ReadTick, StatusLamp } from '../../ui/game';
import { cpuParts, cpuText, memParts, memText } from './procText';
import { LIMITS, lampOf, levelOf, PART_OF, type DiagProcess, type ProcKey } from './status';
import type { RowAction } from './useDiagActions';
import type { ProcSample } from './useProcSamples';
import styles from './Proc.module.css';

const GLYPH: Record<ProcKey, IconName> = { agentd: 'data', avatar: 'user', tts: 'sync', tts_api: 'sync', tts_openai: 'sync', tts_breeze: 'sync', motion: 'sync', mocap: 'sync', llm: 'sync', voice: 'voice', voiceText: 'keys' };
/** Fits the row's shortest height. */
const CHART_H = 96;
const fmtT = (at: number) => formatClock(at, { seconds: true });

export interface ProcRowProps {
  p: DiagProcess;
  metric: 'cpu' | 'mem';
  samples: readonly ProcSample[];
  now: number;
  /** 运行 1 小时 12 分; null while the process does not report its start. */
  uptime: string | null;
  /** agentd is gone: its row reads 没有响应 and its numbers stop. */
  stale: boolean;
  action: RowAction | undefined;
  highlight: boolean;
  onLogs: () => void;
  onRestart: () => void;
  /** Opens the settings row that fixes the process; absent when nothing there needs fixing. */
  onFix?: (() => void) | undefined;
}

/** One process as a statistic row: dark name plate │ curve since the page opened with its two threshold lines │ CPU and memory │ 日志, 重启. */
export function ProcRow({ p, metric, samples, now, uptime, stale, action, highlight, onLogs, onRestart, onFix }: ProcRowProps) {
  const { t } = useTranslation(['diag', 'common']);
  const thresholds = LIMITS[p.key];
  const cores = p.cores ?? 1;
  const lim = { mem: thresholds.mem, cpu: [thresholds.cpu[0] / cores, thresholds.cpu[1] / cores] as [number, number] };
  const metricName = metric === 'cpu' ? 'CPU' : t('shared.memory');
  const [warn, bad] = lim[metric];
  const pts = useMemo(() => samples.map((s): Pt => [s.at, (metric === 'cpu' ? s.cpu : s.mem)[p.key] ?? null]), [samples, metric, p.key]);
  const t0 = samples[0]?.at ?? now;
  const peak = Math.max(0, ...pts.map(([, v]) => v ?? 0));
  const max = Math.max(bad * 1.15, peak * 1.05);
  const mins = Math.max(1, Math.round((now - t0) / MINUTE));
  const fmt = metric === 'cpu' ? cpuText : memText;
  const series = useMemo(() => [{ id: p.key, label: metricName, pts }], [p.key, metricName, pts]);
  const limit = useMemo(
    () => [
      { v: warn, label: t('proc.warnAt', { value: fmt(warn) }), tone: 'warning' as const, name: t('proc.warnLine') },
      { v: bad, label: t('proc.badAt', { value: fmt(bad) }), tone: 'danger' as const, name: t('proc.badLine') },
    ],
    [warn, bad, fmt, t],
  );
  const cpuL = stale ? null : levelOf(p.cpu_percent, lim.cpu);
  const memL = stale ? null : levelOf(p.memory_mb, lim.mem);
  const [cpuV, cpuU] = stale ? ['—', undefined] : cpuParts(p.cpu_percent);
  const [memV, memU] = stale ? ['—', undefined] : memParts(p.memory_mb);
  const state = stale ? 'failed' : lampOf(p);
  const busy = action?.phase === 'busy';
  const few = pts.filter(([, v]) => v != null).length < 2;
  return (
    <div className={styles.row} data-tone={state === 'failed' ? 'bad' : undefined} data-hl={highlight || undefined} data-nav-target={`proc-${p.key}`}>
      <div className={styles.plate}>
        <span className={styles.glyph} aria-hidden="true">
          <Icon name={GLYPH[p.key]} size={20} />
        </span>
        <b className={styles.name} title={p.name}>
          {p.name}
        </b>
        <small className={styles.sub} title={p.pid != null ? `${p.sub} │ pid ${p.pid}` : p.sub}>{p.pid != null ? `${p.sub} │ pid ${p.pid}` : p.sub}</small>
        <span className={styles.state}>
          {busy ? <span className={styles.busy}>{t('proc.restartingMark')}</span> : <StatusLamp state={state} label={stale ? t('common:status.notResponding') : p.state_text} onDark />}
          <small title={p.backoff_s != null && !busy ? t('proc.backoff', { count: p.backoff_s }) : t('proc.uptime', { time: uptime ?? '—' })}>{p.backoff_s != null && !busy ? t('proc.backoff', { count: p.backoff_s }) : t('proc.uptime', { time: uptime ?? '—' })}</small>
          {p.cause && !busy && !stale && <ErrorNotice inline onDark failure={p.cause} component={PART_OF[p.key]} onLogs={null} />}
        </span>
        <i className={styles.bar} aria-hidden="true" />
      </div>
      <div className={styles.cv}>
        <LineChart
          label={t('proc.chartLabel', { name: p.name, metric: metricName, count: mins })}
          series={series}
          t0={t0}
          t1={now}
          yMin={0}
          yMax={max}
          h={CHART_H}
          area
          limit={limit}
          fmtY={fmt}
          fmtT={fmtT}
          st={few ? 'empty' : stale ? 'disconnected' : 'ok'}
          empty={t('proc.justStarted')}
          {...(stale && !few ? { stoppedAt: samples.at(-1)?.at ?? now } : {})}
        />
      </div>
      <div className={styles.reads}>
        <ReadTick value={cpuV} unit={cpuU} label={t('proc.cpuTick')} tone={cpuL ?? 'main'} />
        <span className={styles.mem}>
          <ReadTick value={memV} unit={memU} label={t('proc.memTick', { value: memText(lim.mem[0]) })} tone={memL ?? 'ink'} />
          <span className={styles.meter}>
            <LoadBar variant="port" fraction={stale || p.memory_mb == null ? 0 : p.memory_mb / lim.mem[1]} thresholds={[lim.mem[0] / lim.mem[1]]} label={t('proc.memBar', { name: p.name })} />
          </span>
        </span>
      </div>
      <div className={styles.acts}>
        <Btn size="sm" icon="file" onClick={onLogs}>
          {t('common:nav.logs')}
        </Btn>
        {onFix && (
          <Btn size="sm" go onClick={onFix}>
            {t('common:actions.goToSettings')}
          </Btn>
        )}
        {p.restartable && (
          <Btn size="sm" variant="secondary" icon="refresh" disabled={busy} disabledReason={t('proc.restarting')} onClick={onRestart}>
            {t('shared.restart')}
          </Btn>
        )}
        {action?.phase === 'done' && action.text && <span className={styles.done}>{action.text}</span>}
      </div>
    </div>
  );
}
