import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import type { AgenticComplexBridge } from '../../bridge/protocol';
import { get, seg } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { pushDiagState, useDiagState } from '../../data/diag';
import { fromTraceTurn } from '../../domain/adapt';
import { useRuntimePublic } from '../../data/runtime';
import type { RenderSample, WireTraceTurn } from '../../domain';
import { DAY, HOUR, isoWithOffset } from '../../domain/units';
import type { WireCapabilities, WireDiagItem, WireTraceEvent, WireTurnEvents } from './wire';
import type { DiagTab } from './Overview';
import { AGENTD_CONNECTION_KEY, useAgentdConnection } from '../../data/agentdConnection';

const opts = { staleTime: Number.POSITIVE_INFINITY } as const;

type Supervisor = Awaited<ReturnType<AgenticComplexBridge['supervisor']['state']>>;
/** The shell's own spacing and span of a process's `history`. */
const HISTORY_EVERY_MS = 10_000;
const HISTORY_KEEP_MS = 30 * 60_000;

/** `['diag', 'supervisor']`'s read: the first brings the shell's readings; later ones go without and add their own to those. */
export async function readSupervisor(qc: QueryClient): Promise<Supervisor> {
  const prev = qc.getQueryData<Supervisor>(['diag', 'supervisor']);
  if (!prev) return getBridge().supervisor.state();
  const next = await getBridge().supervisor.state({ history: false });
  const at = Date.now();
  return Object.fromEntries(Object.entries(next).map(([k, s]) => {
    const rows = (prev[k as keyof Supervisor]?.history ?? []).filter((r) => r.at > at - HISTORY_KEEP_MS);
    const last = rows.at(-1);
    const add = (s.cpuPercent != null || s.memoryMB != null) && !(last && at - last.at < HISTORY_EVERY_MS);
    return [k, { ...s, history: add ? [...rows, { at, cpuPercent: s.cpuPercent ?? null, memoryMB: s.memoryMB ?? null }] : rows }];
  })) as Supervisor;
}

/** `/diag/state`, read again on mount, and `at`: when it arrived on the page clock (agentd sends no clock of its own). */
export function useDiagSnap(enabled: boolean) {
  const q = useDiagState({ enabled, ...opts, refetchOnMount: 'always' });
  // dataUpdatedAt is wall time; moved onto the page clock, which the fake bridge pins.
  const at = useMemo(() => q.dataUpdatedAt - Date.now() + appNow(), [q.dataUpdatedAt]);
  // Named fields only: reading every field of the result would redraw the page when a read merely starts.
  return { data: q.data, isError: q.isError, error: q.error, at };
}

/** Bridge-side readings the page needs besides `/diag/state`; each push of the diag stream re-reads those `tab` shows.
 *  `poll`: supervisor.state is read again every 2 s without a push. */
export function useSideReads(enabled: boolean, tab: DiagTab, poll: boolean) {
  const bridge = getBridge();
  const qc = useQueryClient();
  const supervisor = useQuery({ queryKey: ['diag', 'supervisor'], queryFn: () => readSupervisor(qc), enabled, refetchInterval: poll && 2000, refetchIntervalInBackground: true, ...opts });
  const connection = useAgentdConnection(enabled);
  const caps = useQuery({ queryKey: ['diag', 'capabilities'], queryFn: () => get<WireCapabilities>('/capabilities'), enabled, ...opts });
  const avatar = useQuery({ queryKey: ['diag', 'avatar'], queryFn: () => bridge.avatar.details(), enabled: enabled && bridge.capabilities.avatar && (tab === 'overview' || tab === 'render'), ...opts });
  const runtime = useRuntimePublic({ enabled });
  const perms = useQuery({ queryKey: ['diag', 'permissions'], queryFn: () => bridge.permissions.status(), enabled: enabled && tab === 'overview', ...opts });
  const app = useQuery({ queryKey: ['diag', 'app'], queryFn: () => bridge.app.info(), enabled, ...opts });
  return { supervisor, connection, caps, runtime, avatar, perms, app };
}

/** The shell's runtime push: agentd's return re-reads every diag query (the diag stream reconnects silently). */
export function useAgentdRuntime(enabled: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    let up = true;
    return getBridge().app.onRuntime((s) => {
      const now = s.processes.agentd.state === 'running';
      if (now && !up) void qc.invalidateQueries({ queryKey: ['diag'] });
      up = now;
    });
  }, [enabled, qc]);
}

/** diag.subscribe while live: `state` replaces the snapshot and re-reads the bridge side, trace and decision items go to `onItem`, a reload re-reads everything. */
export function useDiagStream(live: boolean, onItem: (kind: 'trace' | 'decision', item: WireDiagItem) => void, onReload?: () => void) {
  const qc = useQueryClient();
  const item = useRef(onItem);
  item.current = onItem;
  const reload = useRef(onReload);
  reload.current = onReload;
  useEffect(() => {
    if (!live) return;
    const reset = () => {
      void qc.invalidateQueries({ queryKey: ['diag'] });
      void qc.invalidateQueries({ queryKey: AGENTD_CONNECTION_KEY });
      void qc.invalidateQueries({ queryKey: ['trace-exact'] });
      reload.current?.();
    };
    return getBridge().diag.subscribe(
      (e) => {
        if (e.event === 'state') {
          pushDiagState(qc, e.data);
          void qc.invalidateQueries({ queryKey: AGENTD_CONNECTION_KEY });
          for (const read of ['supervisor', 'avatar', 'capabilities', 'permissions']) void qc.invalidateQueries({ queryKey: ['diag', read] });
        } else if (e.event === 'trace' || e.event === 'decision') item.current(e.event, JSON.parse(e.data) as WireDiagItem);
        else if (e.event === 'reset' || e.event === 'gap') reset();
      },
      reset,
    );
  }, [live, qc]);
}

/** `/trace/turns` limit cap (trace_store.py PAGE_MAX). */
const TURN_LIMIT = 200;

/** The turns of `range`, newest first, as agentd sends them. */
export function useTurns(range: '24h' | '7d', enabled: boolean) {
  return useQuery({
    queryKey: ['diag', 'turns', range],
    queryFn: async () => {
      const end = appNow();
      const since = isoWithOffset(end - (range === '7d' ? 7 * DAY : DAY));
      const r = await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(since)}&limit=${TURN_LIMIT}`);
      // `truncated`: the read hit the row limit, so older turns are missing.
      return { end, truncated: r.turns.length >= TURN_LIMIT, turns: r.turns.map(fromTraceTurn) };
    },
    // The other range's rows hold the last hour too, so the flow keeps them while this range is read.
    placeholderData: keepPreviousData,
    enabled,
    ...opts,
  });
}

/** Events of the last hour's failed turns, to place each failure on its node. */
export function useFailEvents(ids: readonly string[]) {
  return useQueries({ queries: ids.map((id) => ({ queryKey: ['diag', 'turn', id], queryFn: () => get<WireTurnEvents>(`/trace/turns/${seg(id)}`), ...opts })) });
}

/** The last hour of /trace/decisions: the coding-tool lane's sessions and approvals. */
export function useDecisions(enabled: boolean) {
  return useQuery({
    queryKey: ['diag', 'decisions', 'hour'],
    queryFn: async () => (await get<{ events: WireTraceEvent[] }>(`/trace/decisions?since=${encodeURIComponent(isoWithOffset(appNow() - HOUR))}&limit=100`)).events,
    enabled,
    ...opts,
  });
}

/** The last 60 one-second avatar.onStats samples; nothing is read while paused or without the avatar capability.
 *  While not `shown` they are kept without drawing the page, and handed back whole once it is; with `reads`, a sample
 *  that leaves what the page shows of them unchanged is kept without drawing it. */
export function useRenderStats(enabled: boolean, shown = true, reads?: (samples: readonly RenderSample[]) => string): RenderSample[] {
  const kept = useRef<RenderSample[]>([]);
  const [samples, setSamples] = useState<RenderSample[]>([]);
  const showing = useRef({ shown, reads, drawn: samples });
  showing.current = { shown, reads, drawn: samples };
  useEffect(() => {
    if (shown) setSamples(kept.current);
  }, [shown, reads]);
  useEffect(() => {
    if (!enabled) return;
    return getBridge().avatar.onStats((s) => {
      const x = kept.current;
      const at = s.at ?? appNow();
      const next: RenderSample = { at, fps: s.fps, p95_ms: s.frameMsP95 ?? null, gpu_ms: s.gpuMs ?? null };
      const last = x.at(-1);
      kept.current = (last && at - last.at < 1000 ? [...x.slice(0, -1), next] : [...x, next]).slice(-60);
      const { shown, reads, drawn } = showing.current;
      if (shown && !(reads && reads(kept.current) === reads(drawn))) setSamples(kept.current);
    });
  }, [enabled]);
  return samples;
}
