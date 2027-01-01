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
import type { RenderSample, WireDiagState, WireVoice } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { ttsText, voiceLamp, voiceState } from '../../domain/voiceState';
import { HOUR } from '../../domain/units';
import { Btn, ReadIssue, Kbd, type KbdItem, Menu, type MenuItem, pageKeysOff } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { AwayKeys } from '../../features/fix';
import { Confirm } from '../../shell/feedback';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { toast } from '../../shell/toast';
import { navigate as go, useParam } from '../../shell/nav';
import { useNow } from '../../shell/clock';
import { useHotkeyLabels } from '../../shell/hotkeys';
import { usePlugins } from '../../shell/plugins';
import { useOffDesktop } from '../../features/character/useHostCharacter';
import { useOverview } from '../../data/overview';
import { showHer } from '../character/operatorScene';
import type { RowId } from './coverage';
import { ErrorsView } from './ErrorsView';
import { Overview } from './Overview';
import { renderWhy } from './renderWhy';
import { logOf, servicesOf } from './services';
import { issuesOf, KERNEL_CAPS } from './status';
import { useAgentdRuntime, useDiagSnap, useDiagStream, useFeatureReads, useRenderStats, useSideReads, useTurns } from './useDiag';
import { confirmOf, useDiagActions, viewLogs, type RestartTarget } from './useDiagActions';
import { UsageView } from './UsageView';
import { explain } from '../../domain/errorText';
import type { WireDiagItem } from './wire';
import bars from '../trace/Bars.module.css';
import styles from './Diag.module.css';

/** Trace kinds that add a turn to the list or settle one. */
const LIST_KINDS = new Set(['input.received', 'model.finished', 'playback.ended', 'playback.interrupted', 'cancel.acked', 'turn.settled']);
/** The turn list is read again at most once in this long; events inside it share one read at its end. */
const TURNS_READ_MS = 1000;
const VOICE_SETTINGS = { page: 'features', item: 'tts' } as const;
/** Compare at the displayed precision. The host can cap the user's frame rate on battery or a slower screen. */
const overBudget = (samples: readonly RenderSample[]) => samples.filter((s) =>
  s.p95_ms != null && s.target_fps != null && s.target_fps > 0 && Math.round(s.p95_ms * 10) > Math.round(10_000 / s.target_fps)).length;
/** What the page shows of the renderer's samples: its frame rate, P95 and render scale readings and the seconds over budget. */
const overviewReads = (samples: readonly RenderSample[]) => {
  const last = samples.at(-1);
  return `${last?.fps != null ? Math.round(last.fps) : ''}│${last?.p95_ms?.toFixed(1) ?? ''}│${last?.render_scale ?? ''}│${overBudget(samples)}`;
};

type NowTab = 'overview' | 'usage' | 'errors';

export interface NowViewProps {
  tab: NowTab;
  tabs: ReactNode;
  /** How many tabs the number keys reach. */
  count: number;
  /** 开发者模式: the internal numbers, the curves, the turns and the logs. */
  dev: boolean;
}

/** The tabs that show how things stand now, under one live lamp; each reads only what it shows. */
export function NowView({ tab, tabs, count, dev }: NowViewProps) {
  const { t } = useTranslation(['diag', 'common', 'settings', 'character']);
  const qc = useQueryClient();
  const item = useParam('item');
  const turn = useParam('turn');
  const [paused, setPaused] = useState(false);
  const [confirm, setConfirm] = useState<RestartTarget | null>(null);
  const overview = tab === 'overview';

  const base = useMemo(() => appNow(), []);
  const now = useNow();
  const ds = useDiagSnap();
  const live = !paused;
  const side = useSideReads(overview);
  const flow = dev && tab === 'usage';
  const turns = useTurns(flow);
  const { data: work } = useOverview(flow);
  const plugins = usePlugins();
  const renderAvailable = getBridge().capabilities.avatar;
  const samples = useRenderStats(renderAvailable && overview && !paused, overviewReads);
  const runtime = useRuntimeSnapshot();
  const away = useOffDesktop();
  const hotkeys = useHotkeyLabels();
  const tabKeys = [hotkeys.hk_tab_previous, hotkeys.hk_tab_next].filter((k) => k !== undefined);
  const act = useDiagActions(now);

  const turnsRead = useRef<{ at: number; timer?: ReturnType<typeof setTimeout> }>({ at: -TURNS_READ_MS });
  useEffect(() => {
    const r = turnsRead.current;
    return () => clearTimeout(r.timer);
  }, []);
  const onItem = useCallback(
    (_kind: 'trace' | 'decision', it: WireDiagItem) => {
      if (it.status === 'failed') void qc.invalidateQueries({ queryKey: ['diag', 'errors'] });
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
    setTts({ state: 'probing' });
    resetVoice().then(
      (r) => {
        setTts(r.tts);
        const toSettings = { severity: 'warning', action: { label: t('common:actions.goToSettings'), onClick: () => go(VOICE_SETTINGS) } } as const;
        const [tone, text] = voiceLamp(voiceState(r.tts));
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
        toast(t('now.voiceReconnectFailed', { why: explain(e).text }), { severity: 'danger' });
      },
    );
  }, [qc, t]);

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
  const engine = side.runtime;
  const { table, ...feature } = useFeatureReads(overview && !offline, runtime?.services ?? null, `${String(engine.data?.ready)} ${String(engine.data?.error)}`);

  const caps = side.caps.data ?? null;
  const issues = issuesOf(caps);
  const services =
    runtime && health && side.perms.status !== 'pending'
      ? servicesOf({
          dev,
          now,
          staleAt,
          runtime,
          away,
          health,
          engineReading: plugins.light_ai && engine.isPending,
          model: engine.data?.model ?? null,
          d,
          issues,
          capsUnread: side.caps.isError && !caps,
          caps,
          perms: side.perms.data ?? {},
          plugins,
          table: table.data?.builtin,
          ...feature,
          frames: { fps: last?.fps ?? null, p95: last?.p95_ms ?? null, scale: last?.render_scale ?? null, over: overBudget(samples), why: renderWhy(renderAvailable, health.avatar, side.avatar.data ?? null) },
          app: side.app.data ?? null,
        })
      : null;
  const settled = offline || (!(plugins.light_ai && engine.isPending) && !table.isPending);
  const good = services?.rows.filter((r) => r.state === 'ok' || r.state === 'running').length ?? 0;
  const bad = services?.rows.filter((r) => r.state === 'failed').length ?? 0;
  const log = (id: RowId) => logOf(id, runtime, d);
  const hourTurns = (turns.data ?? []).filter((x) => x.started_at >= now - HOUR);

  // A restart does nothing for one who is hidden or cannot be drawn.
  const hers: MenuItem[] = away === 'hidden' ? [{ kind: 'item', label: t('character:name.show'), onSelect: () => showHer(toast) }] : away ? [] : [
    { kind: 'item', label: t('shared.restartAvatar'), onSelect: () => setConfirm('avatar') },
    { kind: 'sep' },
    { kind: 'item', label: t('now.restartAll'), danger: true, onSelect: () => setConfirm('all') },
  ];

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
    <div className={styles.page} data-page="diag" data-tab={tab}>
      <AwayKeys>
        {dev && (
          <Btn size="sm" go onClick={() => viewLogs('agentd')}>
            {t('common:nav.logs')}
          </Btn>
        )}
        <Btn size="sm" variant="primary" icon="refresh" onClick={() => setConfirm('agentd')}>
          {t('common:actions.restartBackgroundService')}
        </Btn>
      </AwayKeys>
      <ReadIssue q={ds} what={t('reads.state')} />
      {flow && <ReadIssue q={turns} what={t('common:nav.chatTurns')} />}
      {overview && <ReadIssue q={table} what={t('settings:featureBoard.reads')} />}
      <span className={styles.wm} aria-hidden="true">
        DIAG
      </span>
      <PageHeaderSlot
        tabs={tabs}
        right={
          <span className={bars.reads}>
            {overview && services && (
              <span className={bars.reads}>
                <Trans
                  t={t}
                  i18nKey="now.linkReads"
                  values={{ ok: good, bad }}
                  components={{ long: <span className={styles.long} data-fold="1" />, num: <b className="num" />, sl: <span className={bars.sl} />, bad: <b className="num" data-bad={bad > 0 || undefined} /> }}
                />
              </span>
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
          <span className={styles.keys} aria-hidden="true">
            <Kbd
              variant="bar"
              held
              items={[
                ...(tabKeys.length > 0 ? [{ keys: tabKeys, label: t('now.keys.switchTab') }] : []),
                { keys: ['1', String(count)], label: t('now.keys.jumpTab'), more: true },
                ...(dev ? [{ keys: ['Space'], label: t('common:actions.pause'), more: true }] : []),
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
                ...hers,
              ]}
            />
          </>
        }
      />
      {overview && (
        <Overview
          dev={dev}
          live={live}
          now={now}
          base={base}
          item={item}
          services={settled ? services : null}
          runtime={runtime}
          gone={offline}
          others={issues.filter((i) => !KERNEL_CAPS.has(i.id) && i.id !== 'voice')}
          logOf={log}
          actions={act.actions}
          onRestart={setConfirm}
          onVoiceReset={reconnectVoice}
        />
      )}
      {tab === 'usage' && (
        <UsageView
          dev={dev}
          d={d}
          unread={ds.isError && !d}
          staleAt={staleAt}
          flow={{
            turns: hourTurns.length,
            fails: hourTurns.filter((x) => x.result === 'failed').length,
            approvals: work.pending.filter((x) => x.kind === 'approval' && !x.resolved).length,
            unread: turns.isError && !turns.data,
          }}
        />
      )}
      {tab === 'errors' && <ErrorsView now={now} dev={dev} item={item} turn={turn} logOf={log} />}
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
  );
}
