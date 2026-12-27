import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { type HeldLines, type WireDiagGate } from '../../domain';
import i18next, { tKey } from '../../i18n';
import { navigate, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { ReadIssue, SecHead, Skel } from '../../ui';
import { ReadTick } from '../../ui/game';
import { readProactiveStats } from '../settings/api';
import { DeviceRow } from './DeviceRow';
import styles from './GatePanel.module.css';
import view from './UsageView.module.css';

const STATS_REFRESH_MS = 60_000;
/** The row that turns proactive speech back on. */
const SPEAK_WHEN: NavTarget = { page: 'features', item: 'speakWhen' };

/** What currently holds proactive speech back; empty when nothing does. */
function gateHolds(g: WireDiagGate): string[] {
  return [...(g.enabled ? [] : ['off' as const]), ...g.why].map((id) => i18next.t(`diag:gate.hold.${id}`));
}

/** Whether she may speak up now: what holds her back, the lines that wait, and today's count. */
export function GateRow({ waiting, gate }: { waiting: HeldLines[]; gate: WireDiagGate }) {
  const { t } = useTranslation(['diag', 'common']);
  const [held, ...more] = gateHolds(gate);
  const why = [
    ...more,
    ...waiting.map((w) => `${w.label} ${t('gate.waitsFor', { what: w.waits.join(i18next.t('appCommon:listSeparator')) })}`),
    ...(gate.why.includes('dnd') ? [] : [`${t('gate.quiet.name')} ${gate.quiet_hours.length > 0 ? t('gate.quiet.set') : t('gate.quiet.unset')}`]),
  ];
  return (
    <DeviceRow
      icon="voice"
      name={t('gate.name')}
      sub={t('shared.today')}
      state={held ? 'warning' : 'ok'}
      stateLabel={held ?? t('gate.clear')}
      why={why.flatMap((x, i) => [i > 0 && ' │ ', <span key={x}>{x}</span>])}
      reads={
        <>
          <ReadTick value={String(gate.today)} label={t('gate.said')} />
          <ReadTick value={String(gate.blocked_today)} label={t('gate.blocked')} tone="ink" />
        </>
      }
      go={{ label: t('common:actions.goToSettings'), onClick: () => navigate(SPEAK_WHEN) }}
      data-row="gate"
    />
  );
}

const pct = (n: number, total: number): string => (total > 0 ? `${Math.round((n / total) * 100)}%` : '—');
const triggerName = (key: string): string => (i18next.exists(`diag:gate.trigger.${key}`) ? tKey(`diag:gate.trigger.${key}`) : key);

/** The last 7 days: what made her speak up, and how often it was answered. */
export function WeekPanel() {
  const { t } = useTranslation('diag');
  const chat = usePlugins().light_ai;
  // /proactive/stats belongs to light_ai.
  const stats = useQuery({ queryKey: ['proactive', 'stats'], queryFn: () => readProactiveStats(), enabled: chat, refetchInterval: STATS_REFRESH_MS, gcTime: 0 });
  const rows = Object.entries(stats.data ?? {})
    .map(([key, v]) => ({ key, shown: v.shown, answered: v.replied + v.accepted, accepted: v.accepted }))
    .sort((a, b) => b.shown - a.shown);
  const sum = (k: 'shown' | 'answered' | 'accepted') => rows.reduce((s, r) => s + r[k], 0);
  return (
    <section className={view.panel} aria-label={t('gate.week.table')}>
      <SecHead title={t('gate.week.table')} />
      <ReadIssue q={stats} what={t('reads.week')} />
      {!stats.data ? (
        chat && <Skel rows={3} still={stats.isError} />
      ) : (
        <>
          <div className={view.sums}>
            <ReadTick value={String(sum('shown'))} label={t('gate.week.shown')} />
            <ReadTick value={pct(sum('answered'), sum('shown'))} label={t('gate.week.rate')} tone="ink" />
            <ReadTick value={String(sum('accepted'))} label={t('gate.week.accepted')} tone="ink" />
          </div>
          {rows.length > 0 && (
            <table className={styles.table} aria-label={t('gate.week.table')}>
              <thead>
                <tr>
                  <th scope="col">{t('gate.week.trigger')}</th>
                  <th scope="col">{t('gate.week.shown')}</th>
                  <th scope="col">{t('gate.week.responded')}</th>
                  <th scope="col">{t('gate.week.accepted')}</th>
                  <th scope="col">{t('gate.week.rate')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td>{triggerName(r.key)}</td>
                    <td className="num">{r.shown}</td>
                    <td className="num">{r.answered}</td>
                    <td className="num">{r.accepted}</td>
                    <td className="num">
                      <span className={styles.rate}>
                        <i style={{ width: pct(r.answered, r.shown) }} />
                      </span>
                      {pct(r.answered, r.shown)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}
