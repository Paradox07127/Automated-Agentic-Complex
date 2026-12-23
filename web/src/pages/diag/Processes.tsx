import { useMemo, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { AgentdConnection } from '../../bridge/protocol';
import type { RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { UsagePanel, useLoad } from '../../features/usage/ComponentsLoad';
import { SecHead, Skel } from '../../ui';
import { GameSeg } from '../../ui/game';
import { ProcRow } from './ProcRow';
import { lampOf, processesOf, SERVICE_ROWS, type ProcKey } from './status';
import { serviceSettings, viewLogs, type RowAction } from './useDiagActions';
import { seedOf, useProcSamples } from './useProcSamples';
import type { ServiceId } from '../../../../protocol/ui-bridge/shell.mts';
import styles from './Proc.module.css';

export interface ProcessesProps {
  /** null until the shell's runtime snapshot is read. */
  runtime: RuntimeSnapshot | null;
  connection: AgentdConnection | null;
  live: boolean;
  /** The page clock when it opened. */
  base: number;
  /** The `full` demo's process history. */
  full: boolean;
  /** Uptime per process; only agentd reports its start. */
  uptime: Partial<Record<ProcKey, string>>;
  /** agentd is gone: its row stops. */
  agentdGone: boolean;
  actions: Partial<Record<ProcKey, RowAction>>;
  onRestart: (target: 'agentd' | 'avatar') => void;
}

/** The machine's load and each process's curve; it reads the load itself, so a reading redraws nothing else on the page. */
export function Processes({ runtime, connection, live, base, full, uptime, agentdGone, actions, onRestart }: ProcessesProps) {
  const { t } = useTranslation('diag');
  const [metric, setMetric] = useState<'cpu' | 'mem'>('cpu');
  const load = useLoad(live);
  const samples = useProcSamples(load, base, useMemo(() => seedOf(full), [full]));
  const rows = runtime && processesOf(runtime, load, connection);
  const now = samples.at(-1)?.at ?? base;
  const mins = Math.max(1, Math.round((now - (samples[0]?.at ?? now)) / 60_000));
  return (
    <section className={styles.sec} aria-label={t('proc.title')}>
      <SecHead
        title={t('proc.title')}
        micro="PROCESS MONITOR"
        info={t('proc.info')}
        right={
          <GameSeg
            label={t('proc.curve')}
            size="sm"
            value={metric}
            options={[
              { value: 'cpu', label: 'CPU' },
              { value: 'mem', label: t('shared.memory') },
            ]}
            onChange={(v) => setMetric(v as 'cpu' | 'mem')}
          />
        }
      />
      <UsagePanel view={load} processes />
      {!rows ? (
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
                onLogs={() => viewLogs(p.key)}
                onRestart={() => onRestart(p.key as 'agentd' | 'avatar')}
                onFix={SERVICE_ROWS.includes(p.key as ServiceId) && lampOf(p) !== 'ok' ? () => serviceSettings(p.key as ServiceId) : undefined}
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
