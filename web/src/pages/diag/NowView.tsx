// `full` demo: the hourly stage aggregate and the process history show only with the mock data.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import { UsagePanel, useLoad } from '../../features/usage/ComponentsLoad';
import { getBridge } from '../../bridge';
import { AgentdCallError, resetVoice } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { keyText } from '../../bridge/platformText';
import { DIAG_STATE_KEY } from '../../data/diag';
import { formatAgo } from '../../domain/time';
import { formatDuration, type RenderSample, type WireDiagState, type WireVoice } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { ttsText, voiceLamp, voiceState } from '../../domain/voiceState';
import { HOUR, isoToMsOrNull } from '../../domain/units';
import i18next from '../../i18n';
import { Btn, Dialog, Empty, ErrBar, Kbd, Menu, pageKeysOff, Skel, type IconName } from '../../ui';
import { StatusLamp } from '../../ui/game';
import { fxCalm } from '../../ui/fx/motion';
import { useDemo } from '../../shell/demo';
import { BottomBarSlot, PageHeaderSlot } from '../../shell/headerSlot';
import { useToast } from '../../shell/toast';
import { useGo, useNow } from '../overview/nav';
import { demo as slot } from './demoSlot';
import { flowOf, liveEdgeOf, nodeOfKind, waitingApprovals, type NodeId } from './flow';
import { FlowSection, type FailRow } from './FlowSection';
import { bucketsOf, HourBars } from './HourBars';
import { InternalState } from './InternalState';
import { Overview, RestartAgentd, rowsOf, type DiagTab, type OverviewProps } from './Overview';
import { Processes } from './Processes';
import { renderWhy } from './renderWhy';
import { overBudget, Resources } from './Resources';
import { healthOf, issuesOf, processesOf } from './status';
import { UsageCard } from './UsageCard';
import { useAgentdRuntime, useDecisions, useDiagSnap, useDiagStream, useFailEvents, useRenderStats, useSideReads, useTurns } from './useDiag';
import { confirmOf, serviceSettings, useDiagActions, viewLogs, type RestartTarget } from './useDiagActions';
import { seedOf, useProcSamples } from './useProcSamples';
import { sourceLabel } from './model';
import { reasonOf } from './reason';
import type { WireDiagItem } from './wire';
import styles from './Diag.module.css';

/** 回看: what already happened. */
type BackTab = 'turns' | 'lanes' | 'behavior' | 'logs';
export type Tab = DiagTab | BackTab;
// Two groups, 现在 then 回看; the first 回看 tab opens the second group.
export const TABS: ReadonlyArray<{ id: Tab; icon: IconName; wm: string }> = [
  { id: 'overview', icon: 'd-overview', wm: 'DIAG' },
  { id: 'proc', icon: 'd-proc', wm: 'PROC' },
  { id: 'render', icon: 'd-render', wm: 'FRAME' },
  { id: 'flow', icon: 'd-flow', wm: 'FLOW' },
  { id: 'state', icon: 'd-state', wm: 'STATE' },
  { id: 'turns', icon: 'history', wm: 'TRACE' },
  { id: 'lanes', icon: 'hub', wm: 'TRACE' },
  { id: 'behavior', icon: 'hand', wm: 'BEHAVIOR' },
  { id: 'logs', icon: 'file', wm: 'LOG' },
];
export const tabLabel = (id: Tab): string =>
  id === 'overview' ? i18next.t('common:nav.overview') : id === 'turns' ? i18next.t('common:nav.chatTurns') : id === 'logs' ? i18next.t('common:nav.logs') : i18next.t(`diag:tabs.${id}`);
const ROW_ITEMS = new Set(['agentd', 'avatar', 'voice']);
/** Trace kinds that add a turn to the list or settle one. */
const LIST_KINDS = new Set(['input.received', 'model.finished', 'playback.ended', 'playback.interrupted', 'cancel.acked', 'turn.settled']);
/** The turn list is read again at most once in this long; events inside it share one read at its end. */
const TURNS_READ_MS = 1000;
const USER = new Set(['text', 'voice']);
/** Failed turns whose events are read, newest first: the rows a node's failure table shows on one screen; older ones stay on 模型. */
const FAIL_READS = 12;
/** What 总览 shows of the renderer's samples: its frame rate and P95 readings and the seconds over budget. */
const overviewReads = (samples: readonly RenderSample[]) => {
  const last = samples.at(-1);
  return `${last?.fps != null ? Math.round(last.fps) : ''}│${last?.p95_ms?.toFixed(1) ?? ''}│${overBudget(samples)}`;
};

export interface NowViewProps {
  tab: DiagTab;
  item: string | null;
  onTab: (id: Tab) => void;
  tabs: (marks: Partial<Record<Tab, string>>) => ReactNode;
}

/** 现在: 总览, 进程, 帧与负载, 管道, 内部状态. */
export function NowView({ tab, item, onTab, tabs }: NowViewProps) {
  const { t } = useTranslation(['diag', 'common']);
  const { state, demo, still } = useDemo();
  const go = useGo();
  const toast = useToast();
  const qc = useQueryClient();
  const full = demo === 'full';
  const [paused, setPaused] = useState(demo === 'paused');
  const [highlight, setHighlight] = useState<string | null>(item && ROW_ITEMS.has(item) ? item : null);
  const [range, setRange] = useState<'24h' | '7d'>('24h');
  const [metric, setMetric] = useState<'cpu' | 'mem'>('cpu');
  const [node, setNode] = useState<NodeId | null>(null);
  const [confirm, setConfirm] = useState<RestartTarget | null>(demo === 'confirm' ? 'all' : null);

  const enabled = state !== 'loading';
  const base = useMemo(() => appNow(), []);
  const now = useNow(base, still);
  const ds = useDiagSnap(enabled);
  const side = useSideReads(enabled, tab);
  const turns = useTurns(range, enabled);
  const decisions = useDecisions(enabled);
  const renderAvailable = getBridge().capabilities.avatar;
  const samples = useRenderStats(renderAvailable && !paused, tab === 'overview' || tab === 'render', tab === 'overview' ? overviewReads : undefined);
  const act = useDiagActions(now, toast, side.supervisor.data ?? null);
  const seed = useMemo(() => seedOf(full), [full]);
  const load = useLoad(enabled && !paused && (tab === 'proc' || tab === 'overview'));
  const sup = useMemo(() => {
    const data = side.supervisor.data;
    if (!data) return null;
    return Object.fromEntries(Object.entries(data).map(([key, state]) => {
      const group = load?.members.filter((m) => m.id === key && m.rootPid === state.pid) ?? [];
      const cpu = group.flatMap((m) => m.cpuPercent === null ? [] : [m.cpuPercent]);
      return [key, { ...state, cpuPercent: cpu.length ? cpu.reduce((a, b) => a + b, 0) : null,
        memoryMB: group.length ? group.reduce((sum, m) => sum + m.memoryBytes, 0) / 2 ** 20 : null }];
    }));
  }, [side.supervisor.data, load]);
  const sampledAt = useMemo(() => load ? Date.now() : 0, [load]);
  const procSamples = useProcSamples({ data: sup, dataUpdatedAt: side.supervisor.dataUpdatedAt, refetch: side.supervisor.refetch }, base, enabled && !paused && !still && (tab === 'proc' || tab === 'overview'), seed, sampledAt);

  const turnsRead = useRef<{ at: number; timer?: ReturnType<typeof setTimeout> }>({ at: -TURNS_READ_MS });
  useEffect(() => {
    const r = turnsRead.current;
    return () => clearTimeout(r.timer);
  }, []);
  const onItem = useCallback(
    (kind: 'trace' | 'decision', it: WireDiagItem) => {
      if (kind === 'decision') return void qc.invalidateQueries({ queryKey: ['diag', 'decisions'] });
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
  useDiagStream(enabled && !paused, onItem);
  useAgentdRuntime(enabled);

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
        const [tone, text] = voiceLamp(voiceState(r.tts), null);
        if (tone === 'ok') {
          toast(t('now.voiceReconnected'), { severity: 'success' });
        } else if (r.tts.state === 'unreachable') {
          toast(t('now.voiceReconnectFailed', { why: r.tts.reason ? ttsText(r.tts.reason) : t('common:status.cantConnect') }), { severity: 'danger', persistent: true });
        } else if (r.tts.state === 'off') {
          toast(t('now.voiceReconnectOff'), {
            severity: 'warning',
            action: { label: t('common:actions.goToSettings'), onClick: () => go({ page: 'settings', group: 'perm', item: 'tts' }) },
          });
        } else if (tone === 'broken') {
          toast(t('now.voiceReconnectFailed', { why: text }), { severity: 'danger', persistent: true });
        } else if (r.tts.state === 'probing' || r.tts.state === 'unknown') {
          toast(t('now.voiceReconnectProbing'));
        } else {
          toast(t('now.voiceReconnectedSilent', { why: text }), {
            severity: 'warning',
            action: { label: t('common:actions.goToSettings'), onClick: () => go({ page: 'settings', group: 'perm', item: 'tts' }) },
          });
        }
      },
      (e: unknown) => {
        void qc.invalidateQueries({ queryKey: DIAG_STATE_KEY });
        toast(t('now.voiceReconnectFailed', { why: reasonOf(e) }), { severity: 'danger', persistent: true });
      },
    );
  }, [qc, toast, t, go]);

  useEffect(() => {
    if (item && ROW_ITEMS.has(item)) setHighlight(item);
  }, [item]);
  useEffect(() => {
    if (!highlight || still) return;
    const id = setTimeout(() => setHighlight(null), 1600);
    return () => clearTimeout(id);
  }, [highlight, still]);

  const setTab = useCallback((id: DiagTab) => {
    setNode(null);
    onTab(id);
  }, [onTab]);
  const togglePause = useCallback(() => {
    // The stream sent nothing while paused, and resubscribing brings only a fresh state: turns and approvals are read again here.
    if (paused) void qc.invalidateQueries({ queryKey: ['diag'] });
    setPaused((v) => !v);
  }, [paused, qc]);

  const d = ds.data ?? null;
  // An error agentd answered means it is up; only no answer, or 503 while it starts or stops, means it is gone.
  const unanswered = ds.isError && !(ds.error instanceof AgentdCallError && ds.error.status !== 0 && ds.error.status !== 503);
  const connection = unanswered ? 'offline' : (side.connection.data ?? 'connected');
  const last = samples.at(-1) ?? null;
  const health = d || ds.isError ? healthOf(connection, side.runtime.data ?? null, sup, d, last?.fps ?? null) : null;
  const offline = connection === 'offline';
  const staleAt = offline ? (ds.data ? ds.at : 0) : null;
  const unreadAt = ds.isError && !offline && d ? ds.at : null;
  const procs = sup ? processesOf(sup, side.connection.data ?? null, load?.cores) : null;

  const since = now - HOUR;
  const allTurns = useMemo(() => turns.data?.turns ?? [], [turns.data]);
  const { hourTurns, failed, recentFailed } = useMemo(() => {
    const hourTurns = allTurns.filter((t) => t.started_at >= since);
    const failed = hourTurns.filter((t) => t.result === 'failed');
    return { hourTurns, failed, recentFailed: [...failed].sort((a, b) => b.started_at - a.started_at).slice(0, FAIL_READS) };
  }, [allTurns, since]);
  const failReads = useFailEvents(recentFailed.map((t) => t.id));
  // useQueries hands back a new array each render; the reads' update times say when one changed.
  const failReadsAt = failReads.map((q) => q.dataUpdatedAt).join();
  const { failAt, failRows, unplaced } = useMemo(() => {
    const failAt: Record<string, NodeId> = {};
    const failRows: Array<FailRow & { node: NodeId }> = [];
    const unplaced = new Set<string>();
    failReads.forEach((q, i) => {
      const t = recentFailed[i];
      if (!t) return;
      if (!q.data) return void unplaced.add(t.id);
      const bad = q.data?.events.find((e) => e.status === 'failed');
      const at = bad ? nodeOfKind(bad.kind) : null;
      if (at) failAt[t.id] = at;
      const code = bad?.attrs.code ?? bad?.attrs.error ?? bad?.kind ?? i18next.t('common:status.failed');
      failRows.push({ id: t.id, turn_id: t.turn_id, at: t.started_at, src: sourceLabel(USER.has(t.source) ? 'text' : 'proactive'), code: String(code), node: at ?? 'model' });
    });
    return { failAt, failRows, unplaced };
  }, [recentFailed, failReadsAt]);
  const failsUnread = failReads.filter((q) => q.isError && !q.data);
  const hooks = d?.hooks;
  const hookLast = isoToMsOrNull(hooks?.claude.last_at) ?? 0;
  const hookSub = !hooks ? t('flow.hook.readFailed') : hooks.claude.installed ? (hookLast ? formatAgo(now - hookLast) : t('flow.hook.installed')) : t('flow.hook.notInstalled');
  const approvals = useMemo(() => waitingApprovals(decisions.data ?? [], since), [decisions.data, since]);
  const voiceDown = health?.voice.state === 'unreachable';
  const stages = d?.stages;
  const { nodes, edges } = useMemo(
    () =>
      flowOf({
        turns: allTurns,
        decisions: decisions.data ?? [],
        since,
        failAt,
        unplaced,
        voiceDown,
        approvals,
        hookSub,
        hourly: full ? (slot.full?.hourly ?? null) : null,
        p50: Object.fromEntries(Object.entries(stages?.nodes ?? {}).map(([id, s]) => [id, s.p50_ms])),
      }),
    [allTurns, decisions.data, since, failAt, unplaced, voiceDown, approvals, hookSub, full, stages],
  );
  const live = paused || offline ? null : liveEdgeOf(d?.turn.phase);
  const liveAt = live ? (nodes.find((n) => n.id === live[1])?.label ?? null) : null;
  const worst = nodes.filter((n) => (n.stat?.fail ?? 0) > 0).sort((a, b) => (b.stat?.fail ?? 0) - (a.stat?.fail ?? 0))[0];
  const hourTotal = full ? (slot.full?.hourly.ctx.count ?? hourTurns.length) : hourTurns.length;
  const hourFails = full ? nodes.reduce((a, n) => a + (n.stat?.fail ?? 0), 0) : failed.length;
  const turnsUnread = turns.isError && !turns.data ? reasonOf(turns.error) : null;

  const caps = side.caps.data ?? null;
  // A shell without this permission (Windows) leaves it out.
  const screenOff = side.perms.data?.screenRecording === 'denied' || side.perms.data?.screenRecording === 'notDetermined';
  const why = renderWhy(renderAvailable, health?.avatar ?? null, side.avatar.data ?? null);
  const loading = !enabled || (!ds.data && !ds.isError);
  const calm = still || fxCalm();

  const ov: OverviewProps = {
    loading,
    health,
    staleAt,
    unreadAt,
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
    flow: { turns: hourTotal, fails: hourFails, worst: worst ? { label: worst.label, n: worst.stat?.fail ?? 0 } : null, approvals, unread: turnsUnread },
    source: side.app.data ?? null,
    highlight,
    go,
    onTab: setTab,
    onRestart: (t) => setConfirm(t),
    onVoiceReset: reconnectVoice,
  };
  const rows = loading ? { link: [], run: [] } : rowsOf(ov);
  const link = rows.link;
  const linkOk = link.filter((r) => r.state === 'ok').length;
  const linkBad = link.filter((r) => r.state === 'failed').length;

  // Space pauses, Esc first clears the picked flow node.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || pageKeysOff(e)) return;
      if (e.key === 'Escape' && node) {
        e.preventDefault();
        e.stopPropagation();
        setNode(null);
        return;
      }
      if (e.key === ' ' && !offline && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        togglePause();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [node, offline, togglePause]);

  const gone = staleAt != null && tab !== 'overview' && (
    <ErrBar message={t('shared.agentdNotResponding')} staleAt={staleAt || undefined} extra={<RestartAgentd onClick={() => setConfirm('agentd')} />} />
  );
  const c = confirm ? confirmOf(confirm) : null;
  const close = () => setConfirm(null);
  const marks: Partial<Record<Tab, string>> = {
    ...(health?.avatar && procs?.find((p) => p.key === 'avatar')?.tone === 'failed' ? { proc: t('now.avatarDown') } : {}),
    ...(staleAt != null ? { proc: t('shared.agentdNotResponding') } : {}),
    ...(hourFails > 0 && !offline ? { flow: t('now.hourFails', { count: hourFails }) } : {}),
  };

  return (
    <div className={styles.page} data-page="diag" data-tab={tab}>
      <span className={styles.wm} aria-hidden="true">
        {TABS.find((t) => t.id === tab)?.wm}
      </span>
      <PageHeaderSlot
        tabs={tabs(marks)}
        right={
          <span className={styles.reads}>
            {!loading && (
              <Trans
                t={t}
                i18nKey="now.linkReads"
                values={{ ok: linkOk, bad: linkBad }}
                components={{ long: <span className={styles.long} />, num: <b className="num" />, sl: <span className={styles.sl} />, bad: <b className="num" data-bad={linkBad > 0 || undefined} /> }}
              />
            )}
            <span className={styles.lamp} role="status">
              <StatusLamp
                size="sm"
                state={offline ? 'broken' : unreadAt != null ? 'warning' : paused ? 'paused' : 'ok'}
                label={offline ? t('common:status.disconnected') : unreadAt != null ? t('now.readFailed') : paused ? t('common:status.paused') : t('now.live')}
                onDark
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
                { keys: ['Q', 'E'], label: t('now.keys.switchTab') },
                { keys: ['1', '9'], label: t('now.keys.jumpTab') },
                { keys: ['Space'], label: t('common:actions.pause'), more: true },
                { keys: ['esc'], label: node ? t('shared.deselect') : t('common:nav.home') },
              ].map((it) => ({ ...it, keys: it.keys.map((k) => keyText(k)) }))}
            />
          </span>
        }
        actions={
          <>
            <Btn size="sm" icon={paused ? 'play' : 'stop'} disabled={offline} disabledReason={t('shared.agentdGone')} onClick={togglePause}>
              {paused ? t('common:actions.continue') : t('common:actions.pause')}
            </Btn>
            <Btn size="sm" icon="copy" onClick={act.copyDiag}>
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
      {tab === 'overview' && <Overview {...ov} rows={rows} />}
      {tab === 'proc' && (
        <div className={styles.view}>
          {gone}
          <UsagePanel view={load} />
          <Processes
            rows={procs}
            error={side.supervisor.error ? reasonOf(side.supervisor.error) : null}
            onRetry={() => void side.supervisor.refetch()}
            samples={procSamples}
            now={procSamples.at(-1)?.at ?? now}
            metric={metric}
            onMetric={setMetric}
            uptime={health?.agentd.up && health.agentd.started_at ? { agentd: formatDuration(now - health.agentd.started_at) } : {}}
            agentdGone={staleAt != null}
            actions={act.actions}
            highlight={highlight === 'agentd' || highlight === 'avatar' ? highlight : null}
            onRestart={setConfirm}
            onLogs={viewLogs}
            onService={serviceSettings}
          />
        </div>
      )}
      {tab === 'render' && (
        <div className={styles.view}>
          {loading ? <Skel rows={2} shape="cards" /> : <Resources samples={samples} renderWhy={why} details={side.avatar.data ?? null} onProc={() => setTab('proc')} onLogs={() => viewLogs('avatar')} />}
        </div>
      )}
      {tab === 'flow' && (
        <div className={styles.view}>
          {gone}
          <FlowSection
            nodes={nodes}
            edges={edges}
            loading={loading || turns.isPending}
            error={turnsUnread}
            decisionsUnread={decisions.isError && !decisions.data ? reasonOf(decisions.error) : null}
            onRetryDecisions={() => void decisions.refetch()}
            onRetry={() => void turns.refetch()}
            failsUnread={failsUnread.length ? { count: failsUnread.length, why: reasonOf(failsUnread[0]!.error) } : null}
            onRetryFails={() => failsUnread.forEach((q) => void q.refetch())}
            turns={hourTotal}
            fails={hourFails}
            liveAt={liveAt}
            live={live}
            dead={offline}
            calm={calm}
            sel={node}
            onPick={(id) => setNode((x) => (x === id ? null : id))}
            onClear={() => setNode(null)}
            onStation={(station) => go({ page: 'memory', view: 'pipeline', station })}
            failsOf={(id) => failRows.filter((f) => f.node === id)}
            approvals={approvals}
            onTasks={() => go({ page: 'tasks' })}
            onTrace={(turn) => go(turn ? { page: 'diag', tab: 'turns', turn } : { page: 'diag', tab: 'turns' })}
            onChat={() => go({ page: 'chat' })}
            onVoice={() => go({ page: 'settings', group: 'perm', item: 'tts' })}
          >
            <HourBars buckets={bucketsOf(allTurns, range, turns.data?.end ?? now)} range={range} onRange={setRange} onPick={(turn) => go({ page: 'diag', tab: 'turns', turn })} truncated={turns.data?.truncated ?? false} />
            <UsageCard budget={d?.budget ?? null} loading={loading} unread={ds.isError && !d ? reasonOf(ds.error) : null} />
          </FlowSection>
        </div>
      )}
      {tab === 'state' && (
        <div className={styles.view}>
          {gone}
          {d ? (
            <InternalState d={d} />
          ) : loading ? (
            <Skel rows={3} shape="cards" />
          ) : (
            <Empty size="compact" title={t('now.stateGone')} desc={staleAt ? t('now.stateGoneSince', { time: formatClock(staleAt) }) : t('now.stateGoneHint')} />
          )}
        </div>
      )}
      {c && confirm && (
        <Dialog
          open
          danger={c.danger}
          title={c.title}
          onClose={close}
          footer={
            <>
              <Btn variant="secondary" tail="close" onClick={close}>
                {t('common:actions.cancel')}
              </Btn>
              <Btn
                variant={c.danger ? 'danger' : 'primary'}
                tail={c.danger ? 'warn' : undefined}
                onClick={() => {
                  close();
                  act.restart(confirm);
                }}
              >
                {c.label}
              </Btn>
            </>
          }
        >
          <p className={styles.dialogText}>{c.note}</p>
        </Dialog>
      )}
    </div>
  );
}
