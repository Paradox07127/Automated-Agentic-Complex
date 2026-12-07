import { useTranslation } from 'react-i18next';
import { formatClock, formatMs, type WireDiagState } from '../../domain';
import { isoToMs, isoToMsOrNull } from '../../domain/units';
import i18next from '../../i18n';
import { GameTable, LoadBar, StatusLamp, type GameTableRow } from '../../ui/game';
import { None, Panel, Reads } from './Detail';
import { modeLabel, obsReason, obsResult } from './labels';
import { OBS_ID, ObsRecord } from './ObsRecord';
import styles from './Views.module.css';

/** A wait this long fills the bar. */
const WAIT_FULL_MS = 5000;

/** What switches observation off right now, else 开着. */
function switchWord(o: WireDiagState['observation'] | undefined): string {
  if (o?.off) return i18next.t('pipeline:model.why.obsOff');
  const paused = isoToMsOrNull(o?.paused_until);
  if (paused != null) return i18next.t('pipeline:model.why.pausedUntil', { time: formatClock(paused) });
  const quiet = isoToMsOrNull(o?.quiet_until);
  if (quiet != null) return i18next.t('pipeline:model.why.quietUntil', { time: formatClock(quiet) });
  return o?.meeting ? i18next.t('pipeline:model.why.meeting') : i18next.t('pipeline:obs.on');
}

/** 观察：额度读数和最近的请求，一行一次，展开看那一次的详情。 */
export function ObsView({ diag, readAt, now, selected, onSelect }: { diag: Partial<WireDiagState>; readAt: number; now: number; selected: string | null; onSelect: (id: string) => void }) {
  const { t } = useTranslation('pipeline');
  const cols = [
    { key: 'at', label: t('col.time'), width: '76px' },
    { key: 'mode', label: t('obs.col.mode'), width: '84px' },
    { key: 'res', label: t('col.result'), width: '104px' },
    { key: 'why', label: t('obs.col.why'), width: 'minmax(0, 1fr)' },
  ];
  const shots = diag.budget?.screenshots ?? null;
  const o = diag.observation;
  const pending = o?.pending ?? [];
  const recent = o?.recent ?? [];
  const full = shots != null && shots.limit > 0 && shots.used >= shots.limit;
  const rows: GameTableRow[] = [
    ...pending.map((p): GameTableRow => {
      const ms = p.waited_ms + Math.max(0, now - readAt);
      return {
        id: `wait-${p.request_id}`,
        tone: 'run',
        cells: {
          at: t('obs.now'),
          mode: modeLabel(p.mode) ?? t('obs.otherMode'),
          res: <StatusLamp state="running" label={t('obs.waiting')} />,
          why: (
            <span className={styles.wait}>
              <LoadBar variant="port" fraction={ms / WAIT_FULL_MS} label={t('obs.waited', { ms: formatMs(ms) })} />
              <span className="num">{formatMs(ms)}</span>
            </span>
          ),
        },
      };
    }),
    ...recent.map((r): GameTableRow => {
      const res = obsResult(r.state) ?? { state: 'idle' as const, label: t('obs.otherResult') };
      return {
        id: r.request_id,
        ...(r.state === 'failed' ? { tone: 'fail' as const } : {}),
        cells: {
          at: <span className="num">{formatClock(isoToMs(r.at), { seconds: true })}</span>,
          mode: modeLabel(r.mode) ?? t('obs.otherMode'),
          res: <StatusLamp {...res} />,
          why: r.reason ? (obsReason(r.reason) ?? t('obs.otherReason')) : '—',
        },
        ...(OBS_ID.test(r.request_id) ? { body: <ObsRecord id={r.request_id} /> } : {}),
      };
    }),
  ];
  return (
    <>
      <Reads
        cells={[
          { value: shots ? shots.limit - shots.used : '—', label: t('obs.read.left'), tone: full ? 'warn' : 'main' },
          { value: shots?.reserved ?? '—', label: t('obs.read.reserved') },
          { value: shots?.released ?? '—', label: t('obs.read.released'), opt: true },
          { value: switchWord(o), label: t('obs.read.switch'), tone: 'ink' },
        ]}
      />
      <Panel title={t('obs.recent')} count={recent.length} micro="REQUESTS" tip={t('obs.recentTip')}>
        {rows.length > 0 ? <GameTable label={t('obs.recent')} columns={cols} rows={rows} selected={selected} onSelect={onSelect} /> : <None title={t('obs.none')} desc={t('obs.noneHint')} icon="look" />}
      </Panel>
    </>
  );
}
