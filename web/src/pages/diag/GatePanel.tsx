import { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { type HeldLines, type WireDiagGate } from '../../domain';
import i18next from '../../i18n';
import { useDevMode } from '../../shell/devMode';
import { navigate, type NavTarget } from '../../shell/nav';
import { usePlugins } from '../../shell/plugins';
import { Btn } from '../../ui';
import { MicroLabel, StatusLamp } from '../../ui/game';
import { readProactiveStats, type ProactiveStats } from '../settings/api';
import { reasonOf } from './reason';
import styles from './State.module.css';

export interface GatePanelProps {
  waiting: HeldLines[];
  gate: WireDiagGate;
}

const STATS_REFRESH_MS = 60_000;
/** The row that turns proactive speech back on. */
export const SPEAK_WHEN: NavTarget = { page: 'settings', group: 'perm', item: 'speakWhen' };

/** What currently holds proactive speech back (gate switches); empty when nothing does. */
export function gateHolds(g: WireDiagGate): string[] {
  const out: string[] = [];
  const hold = (id: 'off' | 'meeting' | 'offstage' | 'busy' | 'focus' | 'speaking' | 'typing' | 'fullscreen' | 'quietHours') => out.push(i18next.t(`diag:gate.hold.${id}`));
  if (!g.enabled) hold('off');
  if (g.meeting) hold('meeting');
  if (g.stage === 'offstage') hold('offstage');
  if (g.stage === 'quiet') hold('busy');
  if (g.focus) hold('focus');
  if (g.user_speaking) hold('speaking');
  if (g.typing) hold('typing');
  if (g.fullscreen) hold('fullscreen');
  if (g.quiet_now) hold('quietHours');
  return out;
}

const pct = (n: number, total: number): string => (total > 0 ? `${Math.round((n / total) * 100)}%` : '—');

/** One lamp per gate condition, one row per category with lines waiting and what for, today's count with «被拦 N». */
export function GatePanel({ waiting, gate }: GatePanelProps) {
  const { t } = useTranslation(['diag', 'common']);
  const dev = useDevMode();
  const chat = usePlugins().light_ai;
  const [visible, setVisible] = useState(() => !document.hidden);
  const [stats, setStats] = useState<ProactiveStats | null>(null);
  // Why the last stats read failed; shown only while no stats were read.
  const [failed, setFailed] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    const sync = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  useEffect(() => {
    if (!dev) {
      setStats(null);
      setFailed(null);
      return;
    }
    // /proactive/stats belongs to light_ai; a hidden page keeps what it read.
    if (!chat || !visible) return;
    let live = true;
    const load = () => {
      readProactiveStats(7).then(
        (r) => {
          if (!live) return;
          setStats(r ?? {});
          setFailed(null);
        },
        (e: unknown) => live && setFailed(reasonOf(e)),
      );
    };
    load();
    const id = window.setInterval(load, STATS_REFRESH_MS);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [dev, chat, visible, retryKey]);

  const entries = stats ? Object.entries(stats) : [];
  const shown = entries.reduce((s, [, v]) => s + v.shown, 0);
  const replied = entries.reduce((s, [, v]) => s + v.replied, 0);
  const accepted = entries.reduce((s, [, v]) => s + v.accepted, 0);
  const responded = replied + accepted;
  const conds: Array<['switch' | 'meeting' | 'fullscreen' | 'speaking', boolean]> = [
    ['switch', gate.enabled],
    ['meeting', !gate.meeting],
    ['fullscreen', !gate.fullscreen],
    ['speaking', !gate.user_speaking],
  ];

  return (
    <div className={styles.rows}>
      {conds.map(([k, ok]) => (
        <div key={k} className={styles.gr}>
          <span className={styles.k}>{t(`gate.cond.${k}.name`)}</span>
          <StatusLamp state={ok ? 'ok' : 'warning'} label={ok ? t(`gate.cond.${k}.ok`) : t(`gate.cond.${k}.held`)} />
          {k === 'switch' && !ok && (
            <Btn size="sm" go onClick={() => navigate(SPEAK_WHEN)}>
              {t('common:actions.goToSettings')}
            </Btn>
          )}
        </div>
      ))}
      {waiting.map((w) => (
        <div key={w.key} className={styles.gr}>
          <span className={styles.k}>{w.label}</span>
          <span className={styles.v}>{t('gate.waitsFor', { what: w.waits.join(t('shared.listSep')) })}</span>
        </div>
      ))}
      <div className={styles.gr}>
        <span className={styles.k}>{t('gate.today')}</span>
        <span className={styles.v}>
          <b className="num">{gate.today}</b>
          <span className={styles.dim}>
            <Trans t={t} i18nKey="gate.blockedCount" values={{ n: gate.blocked_today }} components={{ num: <b className="num" /> }} />
          </span>
        </span>
      </div>
      <div className={styles.gr}>
        <span className={styles.k}>{t('gate.quiet.name')}</span>
        <span className={styles.v}>{gate.quiet_now ? t('gate.quiet.now') : gate.quiet_hours.length > 0 ? t('gate.quiet.set') : t('gate.quiet.unset')}</span>
      </div>
      {dev && stats == null && failed != null && (
        <>
          <MicroLabel>LAST 7 DAYS</MicroLabel>
          <div className={styles.gr}>
            <span className={styles.dim}>{i18next.t('ui:readFailed', { reason: failed })}</span>
            <Btn size="sm" variant="text" icon="refresh" onClick={() => setRetryKey((k) => k + 1)}>
              {t('common:actions.retry')}
            </Btn>
          </div>
        </>
      )}
      {dev && stats != null && (
        <>
          <MicroLabel>LAST 7 DAYS</MicroLabel>
          <span className={styles.dim}>
            <Trans
              t={t}
              i18nKey="gate.week.summary"
              values={{ shown, responded, rate: pct(responded, shown), accepted }}
              components={{ num: <span className="num" /> }}
            />
          </span>
          {entries.length > 0 && (
            <table className={styles.st7} aria-label={t('gate.week.table')}>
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
                {entries.map(([trigger, v]) => (
                  <tr key={trigger}>
                    <td>{trigger}</td>
                    <td className="num">{v.shown}</td>
                    <td className="num">{v.replied + v.accepted}</td>
                    <td className="num">{v.accepted}</td>
                    <td className="num">{pct(v.replied + v.accepted, v.shown)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
