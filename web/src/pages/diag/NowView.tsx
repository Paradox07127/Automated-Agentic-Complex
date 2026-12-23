import { composeHealth } from '../../domain/adapt';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { AgentdCallError, resetVoice } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { keyText } from '../../bridge/platformText';
import { DIAG_STATE_KEY } from '../../data/diag';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';
import { formatDuration, type RenderSample, type WireDiagState, type WireVoice } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { ttsText, voiceLamp, voiceState } from '../../domain/voiceState';
import { HOUR } from '../../domain/units';
import { Btn, ReadIssue, Kbd, type KbdItem, Menu, pageKeysOff } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { PageReads } from '../../features/fix';
import { useDemo } from '../../shell/demo';
import { Confirm } from '../../shell/feedback';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { toast } from '../../shell/toast';
import { navigate as go, useParam } from '../../shell/nav';
import { useNow } from '../../shell/clock';
import { useOverview } from '../overview/useOverview';
import { Overview, rowsOf, type OverviewProps } from './Overview';
import { renderWhy } from './renderWhy';
import { issuesOf, processesOf } from './status';
import { useAgentdRuntime, useDiagSnap, useDiagStream, useRenderStats, useSideReads, useTurns } from './useDiag';
import { confirmOf, useDiagActions, viewLogs, type RestartTarget } from './useDiagActions';
import { reasonOf } from './reason';
import type { WireDiagItem } from './wire';
import bars from '../trace/Bars.module.css';
import styles from './Diag.module.css';

const ROW_ITEMS = new Set(['agentd', 'avatar', 'voice']);
/** Trace kinds that add a turn to the list or settle one. */
const LIST_KINDS = new Set(['input.received', 'model.finished', 'playback.ended', 'playback.interrupted', 'cancel.acked', 'turn.settled']);
/** The turn list is read again at most once in this long; events inside it share one read at its end. */
const TURNS_READ_MS = 1000;
const VOICE_SETTINGS = { page: 'features', item: 'tts' } as const;
/** One frame at 60 fps. */
const FRAME_BUDGET_MS = 16.7;
/** Seconds of the samples whose P95 frame time went over the budget. */
const overBudget = (samples: readonly RenderSample[]) => samples.filter((s) => s.p95_ms != null && s.p95_ms > FRAME_BUDGET_MS).length;
/** What the page shows of the renderer's samples: its frame rate and P95 readings and the seconds over budget. */
const overviewReads = (samples: readonly RenderSample[]) => {
  const last = samples.at(-1);
  return `${last?.fps != null ? Math.round(last.fps) : ''}│${last?.p95_ms?.toFixed(1) ?? ''}│${overBudget(samples)}`;
};

/** `dev`: 开发者模式, with the tabs, the processes' curves, the turns and what holds her speech back. */
export function NowView({ dev, tabs }: { dev: boolean; tabs?: ReactNode }) {
  const { t } = useTranslation(['diag', 'common']);
  const { still } = useDemo();
  const qc = useQueryClient();
  const item = useParam('item');
  const [paused, setPaused] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<RestartTarget | null>(null);

  const base = useMemo(() => appNow(), []);
  const now = useNow();
  const ds = useDiagSnap();
  const live = !paused;
  const side = useSideReads();
  const turns = useTurns(dev);
  const { data: work } = useOverview(dev);
  const renderAvailable = getBridge().capabilities.avatar;
  const samples = useRenderStats(renderAvailable && !paused, overviewReads);
  const runtime = useRuntimeSnapshot();
  const act = useDiagActions(now);

  const turnsRead = useRef<{ at: number; timer?: ReturnType<typeof setTimeout> }>({ at: -TURNS_READ_MS });
  useEffect(() => {
    const r = turnsRead.current;
    return () => clearTimeout(r.timer);
  }, []);
  const onItem = useCallback(
    (_kind: 'trace' | 'decision', it: WireDiagItem) => {
      const r = turnsRead.current;
      if (!LIST_KINDS.has(it.kind) || r.timer) return;
      const read = () => {
        r.timer = undefined;
        r.at = performance.now();
        void qc.invalidateQueries({ queryKey: ['diag', 'turns'] });
      };
      const wait = r.at + TURNS_READ_MS - performance.now();
      if (wait <= 0) read();
      else r.timer = setTimeout(read, wait);
    },
    [qc],
  );
  useDiagStream(live, onItem);
  useAgentdRuntime(live);

  // 检测中 while the reset runs, then the state it answers; a failure rereads /diag/state.
  const reconnectVoice = useCallback(() => {
    // Only the voice block changes: the snapshot keeps its read time, and a read under way would bring the old block back.
    const setTts = (v: Partial<WireVoice>) => {
      void qc.cancelQueries({ queryKey: DIAG_STATE_KEY });
      qc.setQueryData<WireDiagState>(DIAG_STATE_KEY, (s) => s && { ...s, connections: { ...s.connections, tts: { ...s.connections.tts, ...v } } }, {
        updatedAt: qc.getQueryState(DIAG_STATE_KEY)?.dataUpdatedAt,
      });
    };
    setTts({ state: 'probing', retry_after_s: null });
    resetVoice().then(
      (r) => {
        setTts(r.tts);
        const toSettings = { severity: 'warning', action: { label: t('common:actions.goToSettings'), onClick: () => go(VOICE_SETTINGS) } } as const;
        const [tone, text] = voiceLamp(voiceState(r.tts), null);
        if (tone === 'ok') {
          toast(t('now.voiceReconnected'), { severity: 'success' });
        } else if (r.tts.state === 'unreachable') {
          toast(t('now.voiceReconnectFailed', { why: r.tts.reason ? ttsText(r.tts.reason) : t('common:status.cantConnect') }), { severity: 'danger' });
        } else if (r.tts.state === 'off') {
          toast(t('now.voiceReconnectOff'), toSettings);
        } else if (tone === 'broken') {
          toast(t('now.voiceReconnectFailed', { why: text }), { severity: 'danger' });
        } else if (r.tts.state === 'probing' || r.tts.state === 'unknown') {
          toast(t('now.voiceReconnectProbing'));
        } else {
          toast(t('now.voiceReconnectedSilent', { why: text }), toSettings);
        }
      },
      (e: unknown) => {
        void qc.invalidateQueries({ queryKey: DIAG_STATE_KEY });
        toast(t('now.voiceReconnectFailed', { why: reasonOf(e) }), { severity: 'danger' });
      },
    );
  }, [qc, t]);

  useEffect(() => {
    if (item && ROW_ITEMS.has(item)) setHighlight(item);
  }, [item]);
  useEffect(() => {
    if (!highlight || still) return;
    const id = setTimeout(() => setHighlight(null), 1600);
    return () => clearTimeout(id);
  }, [highlight, still]);

  const togglePause = useCallback(() => {
    // The stream sent nothing while paused, and resubscribing brings only a fresh state: turns are read again here.
    if (paused) void qc.invalidateQueries({ queryKey: ['diag'] });
    setPaused((v) => !v);
  }, [paused, qc]);

  const d = ds.data ?? null;
  // An error agentd answered means it is up; only no answer, or 503 while it starts or stops, means it is gone.
  const unanswered = ds.isError && !(ds.error instanceof AgentdCallError && ds.error.status !== 0 && ds.error.status !== 503);
  const connection = unanswered ? 'offline' : (side.connection ?? 'connected');
  const last = samples.at(-1) ?? null;
  const health = d || ds.isError ? composeHealth(connection, side.runtime.data ?? null, runtime?.processes.avatar.state ?? null, d) : null;
  const offline = connection === 'offline';
  const staleAt = offline ? (ds.data ? ds.at : 0) : null;
  const unreadAt = ds.isError && !offline && d ? ds.at : null;
  const procs = runtime ? processesOf(runtime, null, side.connection) : null;

  const since = now - HOUR;
  const hourTurns = (turns.data ?? []).filter((x) => x.started_at >= since);

  const caps = side.caps.data ?? null;
  // A shell without this permission (Windows) leaves it out.
  const screenOff = side.perms.data?.screenRecording === 'denied' || side.perms.data?.screenRecording === 'notDetermined';
  const why = renderWhy(renderAvailable, health?.avatar ?? null, side.avatar.data ?? null);
  const loading = !ds.data && !ds.isError;

  const ov: OverviewProps = {
    dev,
    loading,
    configError: runtime?.config_error ?? null,
    health,
    staleAt,
    now,
    procs,
    runtime: side.runtime.data ?? null,
    d,
    issues: issuesOf(caps),
    capsUnread: side.caps.isError && !caps,
    screenOff,
    textOnly: caps?.items.share_screenshots?.reason === 'off',
    fps: last?.fps ?? null,
    p95: last?.p95_ms ?? null,
    over: overBudget(samples),
    renderWhy: why,
    flow: {
      turns: hourTurns.length,
      fails: hourTurns.filter((x) => x.result === 'failed').length,
      approvals: work.pending.filter((x) => x.kind === 'approval' && !x.resolved).length,
      unread: turns.isError && !turns.data,
    },
    stateUnread: ds.isError && !d,
    source: side.app.data ?? null,
    highlight,
    go,
    onRestart: setConfirm,
    onVoiceReset: reconnectVoice,
    turn: useParam('turn'),
    processes: {
      runtime,
      connection: side.connection,
      live,
      base,
      uptime: health?.agentd.up && health.agentd.started_at ? { agentd: formatDuration(now - health.agentd.started_at) } : {},
      agentdGone: staleAt != null && !runtime?.config_error,
      actions: act.actions,
    },
  };
  const rows = loading ? { link: [], run: [] } : rowsOf(ov);
  const linkOk = rows.link.filter((r) => r.state === 'ok').length;
  const linkBad = rows.link.filter((r) => r.state === 'failed').length;

  useEffect(() => {
    if (!dev) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      if (e.key === ' ' && !offline && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        togglePause();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dev, offline, togglePause]);

  return (
    <PageReads
      away={offline}
      onDiag
      more={
        <>
          {dev && (
            <Btn size="sm" go onClick={() => viewLogs('agentd')}>
              {t('common:nav.logs')}
            </Btn>
          )}
          <Btn size="sm" variant="primary" icon="refresh" onClick={() => setConfirm('agentd')}>
            {t('common:actions.restartBackgroundService')}
          </Btn>
        </>
      }
    >
      <div className={styles.page} data-page="diag" data-tab="overview">
        <ReadIssue q={ds} what={t('reads.state')} />
        <ReadIssue q={turns} what={t('common:nav.chatTurns')} />
        <span className={styles.wm} aria-hidden="true">
          DIAG
        </span>
        <PageHeaderSlot
          {...(tabs ? { tabs } : {})}
          right={
            <span className={bars.reads}>
              {!loading && (
                <Trans
                  t={t}
                  i18nKey="now.linkReads"
                  values={{ ok: linkOk, bad: linkBad }}
                  components={{ long: <span className={styles.long} data-fold="1" />, num: <b className="num" />, sl: <span className={bars.sl} />, bad: <b className="num" data-bad={linkBad > 0 || undefined} /> }}
                />
              )}
              <span className={styles.lamp} role="status" data-as-of={staleAt || unreadAt ? '' : undefined}>
                <StatusLamp
                  state={offline ? 'broken' : unreadAt != null ? 'warning' : paused ? 'paused' : 'ok'}
                  label={offline ? t('common:status.disconnected') : unreadAt != null ? t('now.readFailed') : paused ? t('common:status.paused') : t('now.live')}
                />
                {staleAt || unreadAt ? <Trans t={t} i18nKey="now.asOf" values={{ time: formatClock(staleAt || unreadAt || 0) }} components={{ num: <span className="num" /> }} /> : null}
              </span>
            </span>
          }
        />
        <BottomBarSlot
          lead={
            <span aria-hidden="true">
              <Kbd
                variant="bar"
                held
                items={[
                  ...(dev
                    ? [
                        { keys: ['Q', 'E'], label: t('now.keys.switchTab') },
                        { keys: ['1', '3'], label: t('now.keys.jumpTab'), more: true },
                        { keys: ['Space'], label: t('common:actions.pause'), more: true },
                      ]
                    : []),
                  { keys: ['esc'], label: t('common:nav.home') },
                ].map((it: KbdItem) => ({ ...it, keys: it.keys.map((k) => keyText(k)) }))}
              />
            </span>
          }
          actions={
            <>
              {dev && (
                <Btn icon={paused ? 'play' : 'stop'} disabled={offline} disabledReason={t('shared.agentdGone')} onClick={togglePause}>
                  {paused ? t('common:actions.continue') : t('common:actions.pause')}
                </Btn>
              )}
              <Btn icon="copy" onClick={act.copyDiag}>
                {t('now.copyDiag')}
              </Btn>
              <Menu
                label={t('shared.restart')}
                align="right"
                items={[
                  { kind: 'item', label: t('common:actions.restartBackgroundService'), onSelect: () => setConfirm('agentd') },
                  { kind: 'item', label: t('shared.restartAvatar'), onSelect: () => setConfirm('avatar') },
                  { kind: 'sep' },
                  { kind: 'item', label: t('now.restartAll'), danger: true, onSelect: () => setConfirm('all') },
                ]}
              />
            </>
          }
        />
        <Overview {...ov} rows={rows} />
        {confirm && (
          <Confirm
            {...confirmOf(confirm)}
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              setConfirm(null);
              void act.restart(confirm);
            }}
          />
        )}
      </div>
    </PageReads>
  );
}
