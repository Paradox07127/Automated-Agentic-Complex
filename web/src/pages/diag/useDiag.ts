import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { get } from '../../bridge/agentd';
import { appNow } from '../../bridge/clock';
import { CAPABILITIES_QUERY } from '../../data/capabilities';
import { pushDiagState, useDiagState } from '../../data/diag';
import { fromTraceTurn } from '../../domain/adapt';
import { useRuntimePublic } from '../../data/runtime';
import type { RenderSample, WireTraceTurn } from '../../domain';
import { HOUR, MINUTE, isoWithOffset } from '../../domain/units';
import type { WireDiagItem } from './wire';
import { agentdUp } from '../../data/agentdUp';
import { useAgentdConnection } from '../../data/runtimeSnapshot';
import type { RuntimeSnapshot } from '../../bridge/runtimeSnapshot';
import { PLUGIN_TABLE_KEY, readPluginTable } from '../../shell/pluginTable';
import { usePlugins } from '../../shell/plugins';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { liveState, readMotion, testMocap } from '../settings/api';

const opts = { staleTime: Number.POSITIVE_INFINITY } as const;

/** `/diag/state`, read again on mount, and `at`: when it arrived on the page clock (agentd sends no clock of its own). */
export function useDiagSnap() {
  const q = useDiagState({ ...opts, refetchOnMount: 'always' });
  // dataUpdatedAt is wall time; moved onto the page clock, which the fake bridge pins.
  const at = useMemo(() => q.dataUpdatedAt - Date.now() + appNow(), [q.dataUpdatedAt]);
  // Named fields only: reading every field of the result would redraw the page when a read merely starts.
  return { data: q.data, status: q.status, isError: q.isError, error: q.error, at, dataUpdatedAt: q.dataUpdatedAt, refetch: q.refetch };
}

/** Bridge-side readings 总览 needs besides `/diag/state`, read while it is `on` screen. The user changes a permission in the system's settings: coming back to the window reads them again. */
export function useSideReads(on: boolean) {
  const bridge = getBridge();
  const connection = useAgentdConnection();
  const { light_ai } = usePlugins();
  const caps = useQuery({ ...CAPABILITIES_QUERY, refetchOnMount: 'always', enabled: on });
  const avatar = useQuery({ queryKey: ['diag', 'avatar'], queryFn: () => bridge.avatar.details(), enabled: on && bridge.capabilities.avatar, ...opts, refetchOnMount: 'always' });
  const runtime = useRuntimePublic({ enabled: on && light_ai });
  const perms = useQuery({ queryKey: ['diag', 'permissions'], queryFn: () => bridge.permissions.status(), ...opts, refetchOnMount: 'always', enabled: on });
  const app = useQuery({ queryKey: ['diag', 'app'], queryFn: () => bridge.app.info(), enabled: on, ...opts });
  const reread = perms.refetch;
  useEffect(() => {
    if (!on) return;
    const onFocus = () => void reread();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [on, reread]);
  return { connection, caps, runtime, avatar, perms, app };
}

/** What the features say of themselves, each read only while its plug-in runs; `engine`: the AI engine's readiness, on which
 *  agentd's account of the plug-ins turns. */
export function useFeatureReads(on: boolean, services: RuntimeSnapshot['services'] | null, engine: string) {
  const plugins = usePlugins();
  const switches = PLUGINS.map((p) => plugins[p.id]).join();
  const read = { ...opts, refetchOnMount: 'always' } as const;
  const table = useQuery({ queryKey: [...PLUGIN_TABLE_KEY, 'diag', switches, engine], queryFn: readPluginTable, placeholderData: keepPreviousData, ...read, enabled: on });
  // At an address or run by the shell, the service's own state says it.
  const motion = useQuery({ queryKey: ['diag', 'motion'], queryFn: readMotion, ...read, enabled: on && plugins.motion_generation && services?.motion.mode === 'app' });
  // `/mocap/health` starts the built-in engine, so only a service that already runs is asked.
  const mocapUp = services?.mocap.reachable === true || services?.mocap.state?.kind === 'running';
  const mocap = useQuery({ queryKey: ['diag', 'mocap'], queryFn: testMocap, ...read, enabled: on && plugins.motion_capture && mocapUp });
  const live = useQuery({ queryKey: ['diag', 'live'], queryFn: liveState, ...read, refetchOnWindowFocus: 'always', enabled: on && plugins.screen_live });
  return { table, motion, mocap: { data: mocapUp ? mocap.data : undefined, error: mocapUp ? mocap.error : null }, live };
}

/** The shell's runtime push: the renderer's details are read again while `live`; agentd's return re-reads every diag query (the diag stream reconnects silently). */
export function useAgentdRuntime(live: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    let up = true;
    return getBridge().app.onRuntime((s) => {
      const now = agentdUp(s);
      if (now && !up) void qc.invalidateQueries({ queryKey: ['diag'] });
      else if (live) void qc.invalidateQueries({ queryKey: ['diag', 'avatar'] });
      up = now;
    });
  }, [live, qc]);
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
      void qc.invalidateQueries({ queryKey: ['trace-exact'] });
      reload.current?.();
    };
    return getBridge().diag.subscribe(
      (e) => {
        if (e.event === 'state' || e.event === 'blocks') {
          const pushed = pushDiagState(qc, e.event, e.data);
          if ('connections' in pushed || 'budget' in pushed) void qc.invalidateQueries({ queryKey: CAPABILITIES_QUERY.queryKey });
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
    refetchOnMount: 'always',
  });
}

/** Keep the last minute of samples. Redraw only when the readings shown on this page change. */
export function useRenderStats(enabled: boolean, reads: (samples: readonly RenderSample[]) => string): RenderSample[] {
  const kept = useRef<RenderSample[]>([]);
  const [samples, setSamples] = useState<RenderSample[]>([]);
  const showing = useRef({ reads, drawn: samples });
  showing.current = { reads, drawn: samples };
  useEffect(() => {
    if (!enabled) return;
    return getBridge().avatar.onStats((s) => {
      // Resubscribing repeats the same timestamp. Distinct one-second samples can arrive less than a second apart.
      kept.current = s ? [...kept.current.filter((x) => x.at < s.at && x.at > s.at - MINUTE), s].slice(-60) : [];
      const { reads, drawn } = showing.current;
      if (reads(kept.current) !== reads(drawn)) setSamples(kept.current);
    });
  }, [enabled]);
  return samples;
}
