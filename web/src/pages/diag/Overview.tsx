import { useMemo, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { SupervisorTarget } from '../../bridge/protocol';
import type { RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import type { LogSourceId } from '../../../../protocol/ui-bridge/shell.mts';
import { stateVisual } from '../../domain/status';
import { MINUTE } from '../../domain/units';
import { useLoad } from '../../features/usage/ComponentsLoad';
import { navigate as go } from '../../shell/nav';
import { switchRoute } from '../../shell/switches';
import { Btn, ErrBar, Icon, SecHead, Skel } from '../../ui';
import { GameSeg, StatusLamp } from '../../ui/game';
import { PROCESS_ROW, rowOfItem, ROWS, type RowId } from './coverage';
import { LoadStrip } from './LoadStrip';
import { Service, type Measured, type Metric, type ServiceProps } from './Service';
import { settingsOf, type ServiceRow } from './services';
import { processesOf, type DiagIssue } from './status';
import type { RowAction } from './useDiagActions';
import { useProcSamples } from './useProcSamples';
import s from './Overview.module.css';

export interface OverviewProps {
  /** 开发者模式: process ids, readings and curves, and the logs. */
  dev: boolean;
  live: boolean;
  now: number;
  /** The page clock when it opened. */
  base: number;
  /** The address's `item`. */
  item: string | null;
  /** null until the states have been read. */
  services: { rows: ServiceRow[]; off: PluginId[] } | null;
  runtime: RuntimeSnapshot | null;
  /** agentd is gone: its readings stop. */
  gone: boolean;
  /** Troubles no row stands for. */
  others: DiagIssue[];
  logOf: (id: RowId) => LogSourceId;
  actions: Partial<Record<SupervisorTarget, RowAction>>;
  onRestart: (target: SupervisorTarget) => void;
  onVoiceReset: () => void;
}

const troubled = (r: ServiceRow) => ['failed', 'warning'].includes(stateVisual(r.state).tone);
/** Where a row stands on the line that hangs off the row above it. */
const childOf = (rows: ServiceRow[], i: number): ServiceProps['child'] => {
  const hangs = (r: ServiceRow | undefined) => r != null && 'child' in ROWS[r.id];
  return hangs(rows[i]) ? (hangs(rows[i + 1]) ? 'mid' : 'last') : undefined;
};

/** Every service once on a device plate; a feature takes a whole plate only when it needs the user or runs a process of its own. */
export function Overview({ dev, live, now, base, item, services, runtime, gone, others, logOf, actions, onRestart, onVoiceReset }: OverviewProps) {
  const { t } = useTranslation(['diag', 'common', 'plugins']);
  // The load is read here, so a reading redraws nothing else on the page.
  const load = useLoad(live);
  const samples = useProcSamples(load, base, dev);
  const [metric, setMetric] = useState<Metric>('cpu');
  const procs = useMemo(() => (dev && runtime ? processesOf(runtime, load, null).filter((p): p is Measured => p.key !== 'helper' && p.pid != null) : []), [dev, runtime, load]);
  const end = samples.at(-1)?.at ?? now;
  const mins = Math.max(1, Math.round((end - (samples[0]?.at ?? end)) / MINUTE));

  const linked = item && services ? rowOfItem(item, (id) => services.rows.some((r) => r.id === id)) : null;
  const target = (id: RowId) => (id === linked ? item! : id);
  const plate = (row: ServiceRow, child?: ServiceProps['child']) => (
    <Service
      key={row.id}
      row={row}
      child={child}
      target={target(row.id)}
      highlight={row.id === linked}
      dev={dev}
      procs={procs.filter((p) => PROCESS_ROW[p.key] === row.id)}
      metric={metric}
      samples={samples}
      mins={mins}
      stale={gone && row.id === 'agentd'}
      log={logOf(row.id)}
      action={row.restart && actions[row.restart]}
      onRestart={onRestart}
      onVoiceReset={onVoiceReset}
    />
  );
  const of = (group: 'service' | 'feature') => services?.rows.filter((r) => ROWS[r.id].group === group) ?? [];
  const parts = of('service'), features = of('feature');
  const wide = features.filter((r) => troubled(r) || procs.some((p) => PROCESS_ROW[p.key] === r.id));
  const calm = features.filter((r) => !wide.includes(r));

  return (
    <div className={s.view}>
      {others.map((i) => (
        <ErrBar
          key={i.id}
          tone="warning"
          message={`${i.title} │ ${i.detail}`}
          extra={
            i.to && (
              <Btn size="sm" onClick={() => go(i.to!)}>
                {t('common:actions.goToSettings')}
              </Btn>
            )
          }
        />
      ))}
      <LoadStrip view={load} />
      <SecHead
        title={t('overview.link')}
        count={services ? parts.length : undefined}
        micro="SERVICE DEVICE LINK"
        right={
          dev && (
            <span className={s.metric}>
              <span className={s.legend}>
                <Trans t={t} i18nKey="proc.legend" values={{ metric: metric === 'cpu' ? 'CPU' : t('shared.memory') }} count={mins} components={{ num: <span className="num" /> }} />
              </span>
              <GameSeg
                label={t('proc.curve')}
                size="sm"
                value={metric}
                options={[
                  { value: 'cpu', label: 'CPU' },
                  { value: 'mem', label: t('shared.memory') },
                ]}
                onChange={(v) => setMetric(v as Metric)}
              />
            </span>
          )
        }
      />
      {!services ? (
        <Skel rows={6} shape="cards" />
      ) : (
        <>
          <div className={s.board}>{parts.map((r, i) => plate(r, childOf(parts, i)))}</div>
          <SecHead title={t('common:nav.features')} count={features.length} micro="FEATURE LINK" />
          <div className={s.board}>
            {wide.map((r) => plate(r))}
            {calm.length > 0 && (
              <div className={s.tiles}>
                {calm.map((r) => (
                  <Tile key={r.id} row={r} target={target(r.id)} highlight={r.id === linked} />
                ))}
              </div>
            )}
          </div>
          {services.off.length > 0 && (
            <div className={s.off} role="group" aria-label={t('overview.off')}>
              <span>{t('overview.off')}</span>
              {services.off.map((id) => (
                <button key={id} type="button" data-off={id} onClick={() => go(switchRoute(id))}>
                  {t(`plugins:${id}`)}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** A feature that needs nothing: a small plate that opens its card. */
function Tile({ row, target, highlight }: { row: ServiceRow; target: string; highlight: boolean }) {
  const { icon, name } = ROWS[row.id];
  return (
    <button type="button" className={s.tile} data-row={row.id} data-hl={highlight || undefined} data-nav-target={`proc-${target}`} title={row.why ?? undefined} onClick={() => go(settingsOf(row.id)!)}>
      <span className={s.plate}>
        <span className={s.glyph} aria-hidden="true">
          <Icon name={icon} size={16} />
        </span>
        <b className={s.name}>{name()}</b>
      </span>
      <span className={s.lamp}>
        <StatusLamp state={row.state} label={row.word} size="sm" />
      </span>
    </button>
  );
}
