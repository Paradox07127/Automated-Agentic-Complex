import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { SupervisorTarget } from '../../bridge/protocol';
import type { LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import { LineChart, type Pt } from '../../charts';
import { failureLine } from '../../domain/errorText';
import { navigate as go } from '../../shell/nav';
import { toast } from '../../shell/toast';
import { Btn } from '../../ui';
import { LoadBar, ReadTick } from '../../ui/game';
import { showHer } from '../character/operatorScene';
import { ROWS } from './coverage';
import { DeviceRow, type DeviceRowProps } from './DeviceRow';
import { cpuParts, memParts, memText } from './procText';
import type { ServiceRow } from './services';
import { LIMITS, levelOf, PART_OF, type DiagProcess } from './status';
import { viewLogs, type RowAction } from './useDiagActions';
import type { ProcSample } from './useProcSamples';
import s from './Service.module.css';

export type Metric = 'cpu' | 'mem';
/** A process whose load is read; the platform helper's is part of the shell's. */
export type Measured = DiagProcess & { key: keyof typeof LIMITS };

const cpuText = (v: number | null) => cpuParts(v).join('');
const sum = (values: (number | null)[]) => values.reduce<number | null>((a, v) => (v == null ? a : (a ?? 0) + v), null);
/** The attention and too-high lines of a process: CPU as a share of the machine, memory in MB. */
const linesOf = ({ key, cores }: Measured) => ({ mem: LIMITS[key].mem, cpu: LIMITS[key].cpu.map((v) => v / cores) as [number, number] });
const linesTogether = (procs: Measured[], metric: Metric) => [0, 1].map((i) => procs.reduce((a, p) => a + linesOf(p)[metric][i]!, 0)) as [number, number];

export interface ServiceProps {
  row: ServiceRow;
  child: DeviceRowProps['child'];
  /** The word an address names it by. */
  target: string;
  /** An address points at it. */
  highlight: boolean;
  dev: boolean;
  /** Its processes; none out of 开发者模式. */
  procs: Measured[];
  metric: Metric;
  samples: readonly ProcSample[];
  mins: number;
  /** agentd is gone: its numbers stop. */
  stale: boolean;
  log: LogSourceId;
  action: RowAction | undefined;
  onRestart: (target: SupervisorTarget) => void;
  onVoiceReset: () => void;
}

/** One service on its device plate: lamp and reason, its processes' curve, the keys that fix it, CPU and memory, the way to its settings. */
export function Service({ row, child, target, highlight, dev, procs, metric, samples, mins, stale, log, action, onRestart, onVoiceReset }: ServiceProps) {
  const { t } = useTranslation(['diag', 'common', 'character']);
  const { icon, name } = ROWS[row.id];
  const busy = action?.phase === 'busy';
  const pid = procs.length === 1 && procs[0]!.pid != null ? `pid ${procs[0]!.pid}` : null;
  const why = busy ? '' : [row.why, row.cause && failureLine(row.cause, PART_OF[row.id]), action?.phase === 'done' && action.text].filter(Boolean).join(' │ ');
  return (
    <DeviceRow
      icon={icon}
      name={name()}
      sub={[row.sub, pid].filter(Boolean).join(' │ ') || undefined}
      state={busy ? 'waiting' : row.state}
      stateLabel={busy ? t('proc.restarting') : row.word}
      why={why || undefined}
      chart={procs.length > 0 ? <Curve name={name()} {...{ procs, metric, samples, mins, stale }} /> : undefined}
      actions={
        <span className={s.acts}>
          {row.id === 'voice' && row.state === 'failed' && (
            <Btn size="sm" variant="secondary" icon="refresh" onClick={onVoiceReset}>
              {t('overview.voice.reconnect')}
            </Btn>
          )}
          {row.restart && (
            <Btn size="sm" variant="secondary" icon="refresh" disabled={busy} disabledReason={t('proc.restarting')} onClick={() => onRestart(row.restart!)}>
              {t('shared.restart')}
            </Btn>
          )}
          {row.hidden && (
            <Btn size="sm" variant="secondary" onClick={() => showHer(toast)}>
              {t('character:name.show')}
            </Btn>
          )}
          {dev && (procs.length > 0 || row.cause || row.state === 'failed') && (
            <Btn size="sm" icon="file" onClick={() => viewLogs(log)}>
              {t('common:nav.logs')}
            </Btn>
          )}
        </span>
      }
      reads={procs.length > 0 ? <Reads name={name()} procs={procs} stale={stale} /> : undefined}
      micro={row.id.replaceAll('_', ' ').toUpperCase()}
      {...(row.to && { go: { label: t('common:actions.goToSettings'), external: true, onClick: () => go(row.to!) } })}
      child={child}
      highlight={highlight}
      data-row={row.id}
      data-nav-target={`proc-${target}`}
    />
  );
}

function Reads({ name, procs, stale }: { name: string; procs: Measured[]; stale: boolean }) {
  const { t } = useTranslation('diag');
  const cpu = stale ? null : sum(procs.map((p) => p.cpu_percent));
  const mem = stale ? null : sum(procs.map((p) => p.memory_mb));
  /** The worst of its processes'. */
  const level = (metric: Metric) => {
    const all = stale ? [] : procs.map((p) => levelOf(metric === 'cpu' ? p.cpu_percent : p.memory_mb, linesOf(p)[metric]));
    return all.find((l) => l === 'bad') ?? all.find((l) => l === 'warn');
  };
  const [warn, bad] = linesTogether(procs, 'mem');
  const [cpuV, cpuU] = cpuParts(cpu);
  const [memV, memU] = memParts(mem);
  return (
    <>
      <ReadTick value={cpuV} unit={cpuU} label="CPU" tone={level('cpu') ?? 'main'} />
      <span className={s.mem}>
        <ReadTick value={memV} unit={memU} label={t('shared.memory')} tone={level('mem') ?? 'ink'} />
        <span className={s.meter}>
          <LoadBar variant="port" fraction={mem == null ? 0 : mem / bad} thresholds={[warn / bad]} label={t('proc.memBar', { name })} />
        </span>
      </span>
    </>
  );
}

/** Its processes together, as the readings beside it. */
function Curve({ name, procs, metric, samples, mins, stale }: Pick<ServiceProps, 'procs' | 'metric' | 'samples' | 'mins' | 'stale'> & { name: string }) {
  const { t } = useTranslation('diag');
  const fmt = metric === 'cpu' ? cpuText : memText;
  const metricName = metric === 'cpu' ? 'CPU' : t('shared.memory');
  const keys = procs.map((p) => p.key).join();
  const points = useMemo(
    () => samples.map((x): Pt => [x.at, sum((keys.split(',') as Measured['key'][]).map((key) => x[metric][key] ?? null))]),
    [keys, samples, metric],
  );
  const [warn, bad] = linesTogether(procs, metric);
  const limits = useMemo(
    () => [
        { v: warn, label: t('proc.warnAt', { value: fmt(warn) }), tone: 'warning' as const, name: t('proc.warnLine') },
        { v: bad, label: t('proc.badAt', { value: fmt(bad) }), tone: 'danger' as const, name: t('proc.badLine') },
      ],
    [warn, bad, fmt, t],
  );
  return <LineChart label={t('proc.chartLabel', { name, metric: metricName, count: mins })} metric={metricName} empty={t('proc.justStarted')} fmtY={fmt} {...{ points, limits, stale }} />;
}
