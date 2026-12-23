import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { pushDiagState, useDiagState } from '../../data/diag';
import { fromTraceTurn } from '../../domain/adapt';
import { useRuntimePublic } from '../../data/runtime';
import type { RenderSample, WireTraceTurn } from '../../domain';
import { HOUR, isoWithOffset } from '../../domain/units';
import type { WireCapabilities, WireDiagItem } from './wire';
import { AGENTD_CONNECTION_KEY, useAgentdConnection } from '../../data/agentdConnection';

const opts = { staleTime: Number.POSITIVE_INFINITY } as const;

/** `/diag/state`, read again on mount, and `at`: when it arrived on the page clock (agentd sends no clock of its own). */
export function useDiagSnap(enabled: boolean) {
  const q = useDiagState({ enabled, ...opts, refetchOnMount: 'always' });
  // dataUpdatedAt is wall time; moved onto the page clock, which the fake bridge pins.
  const at = useMemo(() => q.dataUpdatedAt - Date.now() + appNow(), [q.dataUpdatedAt]);
  // Named fields only: reading every field of the result would redraw the page when a read merely starts.
  return { data: q.data, isError: q.isError, error: q.error, at };
}

/** Bridge-side readings the page needs besides `/diag/state`. The user changes a permission in the system's settings: coming back to the window reads them again. */
export function useSideReads(enabled: boolean) {
  const bridge = getBridge();
  const connection = useAgentdConnection(enabled);
  const caps = useQuery({ queryKey: ['diag', 'capabilities'], queryFn: () => get<WireCapabilities>('/capabilities'), enabled, ...opts });
  const avatar = useQuery({ queryKey: ['diag', 'avatar'], queryFn: () => bridge.avatar.details(), enabled: enabled && bridge.capabilities.avatar, ...opts });
  const runtime = useRuntimePublic({ enabled });
  const perms = useQuery({ queryKey: ['diag', 'permissions'], queryFn: () => bridge.permissions.status(), enabled, ...opts, refetchOnMount: 'always' });
  const app = useQuery({ queryKey: ['diag', 'app'], queryFn: () => bridge.app.info(), enabled, ...opts });
  const reread = perms.refetch;
  useEffect(() => {
    if (!enabled) return;
    const onFocus = () => void reread();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [enabled, reread]);
  return { connection, caps, runtime, avatar, perms, app };
}

/** The shell's runtime push: the renderer's details are read again while `live`; agentd's return re-reads every diag query (the diag stream reconnects silently). */
export function useAgentdRuntime(enabled: boolean, live: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    let up = true;
    return getBridge().app.onRuntime((s) => {
      const now = s.processes.agentd.state === 'running';
      if (now && !up) void qc.invalidateQueries({ queryKey: ['diag'] });
      else if (live) void qc.invalidateQueries({ queryKey: ['diag', 'avatar'] });
      up = now;
    });
  }, [enabled, live, qc]);
}

/** diag.subscribe while live: `state` and `blocks` go into the snapshot, trace and decision items go to `onItem`, a reload re-reads everything. */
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
        if (e.event === 'state' || e.event === 'blocks') {
          pushDiagState(qc, e.event, e.data);
          const pushed = JSON.parse(e.data) as object;
          if ('connections' in pushed || 'budget' in pushed) void qc.invalidateQueries({ queryKey: ['diag', 'capabilities'] });
        } else if (e.event === 'trace' || e.event === 'decision') item.current(e.event, JSON.parse(e.data) as WireDiagItem);
        else if (e.event === 'reset' || e.event === 'gap') reset();
      },
      reset,
    );
  }, [live, qc]);
}

/** `/trace/turns` limit cap (trace_store.py PAGE_MAX). */
const TURN_LIMIT = 200;

/** The turns of the last hour, newest first, as agentd sends them. */
export function useTurns(enabled: boolean) {
  return useQuery({
    queryKey: ['diag', 'turns'],
    queryFn: async () => (await get<{ turns: WireTraceTurn[] }>(`/trace/turns?since=${encodeURIComponent(isoWithOffset(appNow() - HOUR))}&limit=${TURN_LIMIT}`)).turns.map(fromTraceTurn),
    enabled,
    ...opts,
  });
}

/** The last 60 one-second avatar.onStats samples; nothing is read while paused or without the avatar capability.
 *  With `reads`, a sample that leaves what the page shows of them unchanged is kept without drawing the page. */
export function useRenderStats(enabled: boolean, reads?: (samples: readonly RenderSample[]) => string): RenderSample[] {
  const kept = useRef<RenderSample[]>([]);
  const [samples, setSamples] = useState<RenderSample[]>([]);
  const showing = useRef({ reads, drawn: samples });
  showing.current = { reads, drawn: samples };
  useEffect(() => {
    if (!enabled) return;
    return getBridge().avatar.onStats((s) => {
      const x = kept.current;
      const at = s.at ?? appNow();
      const next: RenderSample = { at, fps: s.fps, p95_ms: s.frameMsP95 ?? null, gpu_ms: s.gpuMs ?? null };
      const last = x.at(-1);
      kept.current = (last && at - last.at < 1000 ? [...x.slice(0, -1), next] : [...x, next]).slice(-60);
      const { reads, drawn } = showing.current;
      if (!reads || reads(kept.current) !== reads(drawn)) setSamples(kept.current);
    });
  }, [enabled]);
  return samples;
}
