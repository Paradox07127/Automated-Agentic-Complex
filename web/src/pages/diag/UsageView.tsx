import { useTranslation } from 'react-i18next';
import { fromWaiting } from '../../domain/adapt';
import type { WireDiagState } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate as go } from '../../shell/nav';
import { Skel } from '../../ui';
import { ReadTick } from '../../ui/game';
import { DeviceRow, type DeviceRowProps } from './DeviceRow';
import { GateRow, WeekPanel } from './GatePanel';
import { MoodPanel } from './MoodPanel';
import { UsageCard } from './UsageCard';
import s from './UsageView.module.css';

export interface UsageViewProps {
  /** 开发者模式: the last hour's turns, what holds her speech back, her mood, and the calls by kind and channel. */
  dev: boolean;
  d: WireDiagState | null;
  /** `/diag/state` could not be read, and nothing has been. */
  unread: boolean;
  /** agentd is gone: the time of the last data (0 when nothing was read). */
  staleAt: number | null;
  /** `unread`: /trace/turns could not be read, and nothing has been. */
  flow: { turns: number; fails: number; approvals: number; unread: boolean };
}

export function UsageView({ dev, d, unread, staleAt, flow }: UsageViewProps) {
  const calls = <UsageCard budget={d?.budget ?? null} calls={dev} unread={unread} />;
  if (!dev) return <div className={s.view}>{calls}</div>;
  return (
    <div className={s.view}>
      <div className={s.board}>
        <Turns staleAt={staleAt} flow={flow} />
        {d ? <GateRow waiting={fromWaiting(d.gate)} gate={d.gate} /> : <Skel rows={1} still={unread} />}
      </div>
      <div className={s.cols}>
        <WeekPanel />
        {calls}
        <MoodPanel />
      </div>
    </div>
  );
}

function Turns({ staleAt, flow: f }: Pick<UsageViewProps, 'staleAt' | 'flow'>) {
  const { t } = useTranslation(['diag', 'common']);
  const waits = f.approvals ? t('shared.approvals', { count: f.approvals }) : undefined;
  const state = (): Pick<DeviceRowProps, 'state' | 'stateLabel' | 'why' | 'dim'> => {
    if (staleAt != null)
      return { state: 'idle', stateLabel: staleAt ? t('overview.flow.stoppedAt', { time: formatClock(staleAt) }) : t('common:status.unknown'), why: t('overview.flow.gone'), dim: true };
    if (f.unread) return { state: 'idle', stateLabel: t('common:status.unknown'), dim: true };
    if (f.fails > 0) return { state: 'warning', stateLabel: t('overview.flow.hasFails'), why: waits };
    if (waits) return { state: 'waiting', stateLabel: t('overview.flow.attention'), why: waits };
    if (f.turns === 0) return { state: 'idle', stateLabel: t('common:status.idle'), why: t('shared.noTurnsLastHour') };
    return { state: 'ok', stateLabel: t('overview.flow.ok'), why: t('overview.flow.noFails') };
  };
  return (
    <DeviceRow
      icon="hub"
      name={t('common:nav.chatTurns')}
      sub={t('shared.lastHour')}
      {...state()}
      reads={
        <>
          <ReadTick value={f.unread ? '—' : String(f.turns)} label={t('overview.flow.turns')} />
          <ReadTick value={f.unread ? '—' : String(f.fails)} label={t('common:status.failed')} tone={f.fails ? 'bad' : 'ink'} />
        </>
      }
      go={{ label: t('common:nav.chatTurns'), onClick: () => go({ page: 'diag', tab: 'turns' }) }}
      data-row="flow"
    />
  );
}
