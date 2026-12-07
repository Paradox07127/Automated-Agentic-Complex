import { Trans, useTranslation } from 'react-i18next';
import type { ServiceId } from '../../bridge/protocol';
import { Btn, Empty, SecHead, Skel } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ProcRow } from './ProcRow';
import { cpuText, memText } from './procText';
import { lampOf, SERVICE_ROWS, type DiagProcess, type ProcKey } from './status';
import type { RowAction } from './useDiagActions';
import type { ProcSample } from './useProcSamples';
import styles from './Proc.module.css';

export interface ProcessesProps {
  /** supervisor.state rows; null before the first read. */
  rows: DiagProcess[] | null;
  /** Why supervisor.state could not be read. */
  error: string | null;
  onRetry: () => void;
  samples: readonly ProcSample[];
  now: number;
  metric: 'cpu' | 'mem';
  onMetric: (m: 'cpu' | 'mem') => void;
  /** Uptime per process; only agentd reports its start. */
  uptime: Partial<Record<ProcKey, string>>;
  /** agentd is gone: its row stops. */
  agentdGone: boolean;
  actions: Partial<Record<ProcKey, RowAction>>;
  highlight: ProcKey | null;
  onRestart: (target: 'agentd' | 'avatar') => void;
  onLogs: (key: ProcKey) => void;
  /** A service's row in 设置 › 服务. */
  onService?: (key: ServiceId) => void;
}

const SERVICES: ReadonlySet<ProcKey> = new Set(SERVICE_ROWS);

/** 进程：one statistic row per supervised process; the CPU / 内存 switch picks what every curve draws. */
export function Processes({ rows, error, onRetry, samples, now, metric, onMetric, uptime, agentdGone, actions, highlight, onRestart, onLogs, onService }: ProcessesProps) {
  const cpu = rows?.reduce((a, p) => a + (p.cpu_percent ?? 0), 0) ?? 0;
  const mem = rows?.reduce((a, p) => a + (p.memory_mb ?? 0), 0) ?? 0;
  const mins = Math.max(1, Math.round((now - (samples[0]?.at ?? now)) / 60_000));
  const { t } = useTranslation(['diag', 'common']);
  return (
    <section className={styles.sec} aria-label={t('tabs.proc')}>
      <SecHead
        title={t('tabs.proc')}
        count={rows?.length}
        micro="PROCESS MONITOR"
        info={t('proc.info')}
        right={
          <>
            {rows && (
              <span className={styles.total}>
                <Trans t={t} i18nKey="proc.total" values={{ cpu: cpuText(cpu), mem: memText(mem) }} components={{ num: <b className="num" /> }} />
              </span>
            )}
            <GameSeg
              label={t('proc.curve')}
              size="compact"
              value={metric}
              options={[
                { value: 'cpu', label: 'CPU' },
                { value: 'mem', label: t('shared.memory') },
              ]}
              onChange={(v) => onMetric(v === 'mem' ? 'mem' : 'cpu')}
            />
          </>
        }
      />
      {error && !rows ? (
        <Empty
          size="compact"
          title={t('proc.unreadable')}
          desc={error}
          action={
            <Btn size="sm" variant="secondary" icon="refresh" onClick={onRetry}>
              {t('common:actions.retry')}
            </Btn>
          }
        />
      ) : !rows ? (
        <Skel rows={3} shape="cards" />
      ) : (
        <>
          <div className={styles.board}>
            {rows.map((p) => (
              <ProcRow
                key={p.key}
                p={p}
                metric={metric}
                samples={samples}
                now={now}
                uptime={uptime[p.key] ?? null}
                stale={agentdGone && p.key === 'agentd'}
                action={actions[p.key]}
                highlight={highlight === p.key}
                onLogs={() => onLogs(p.key)}
                onRestart={() => onRestart(p.key as 'agentd' | 'avatar')}
                onFix={onService && SERVICES.has(p.key) && lampOf(p) !== 'ok' ? () => onService(p.key as ServiceId) : undefined}
              />
            ))}
          </div>
          <p className={styles.legend}>
            <Trans t={t} i18nKey="proc.legend" values={{ metric: metric === 'cpu' ? 'CPU' : t('shared.memory') }} count={mins} components={{ num: <span className="num" /> }} />
          </p>
        </>
      )}
    </section>
  );
}
