import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getBridge, type StreamEvent } from '../../bridge';
import { type RunTools, toolOf, toolsAfter } from '../../data/runTools';
import { dayKey, type ActiveRun, type Plan, type StepStatus } from '../../domain';
import type { DemoState } from '../../shell/demo';
import { usePlugins } from '../../shell/plugins';
import { errText } from '../../features/error';
import { runtimeOf, useKernelRead, withRuntime } from './kernel';
import { clock, emptyWork, overviewOf, readDay, readRole, readRunning, readSnapshot, sparseWork, type RoleRead, type RunningRead, type SnapshotRead } from './load';
import { loadBrief, type OverviewBrief } from './loadBrief';
import type { WireDaySegments } from './wire';


/** `demo=sparse` reads the full mocks and keeps a quiet day's share; only the fake bridge honours it. */
const sparseDemo = (demo: string | null) => demo === 'sparse' && !window.agenticComplex;

function sparseBrief(b: OverviewBrief): OverviewBrief {
  return { episodes: b.episodes && b.episodes.slice(-2), convs: b.convs && b.convs.slice(0, 1).map((c) => ({ ...c, busy: false, turns: c.turns.slice(-1) })) };
}

/** Feed events after which the snapshot is read again. */
const RELOAD_ON: ReadonlySet<string> = new Set(['agent_run', 'agent_interaction', 'delivery', 'commitment', 'approval', 'task']);
const STEP_STATUS: ReadonlySet<string> = new Set(['pending', 'in_progress', 'waiting', 'completed', 'failed']);
const REFRESH_MS = 60_000;

interface FeedPlan {
  run_id: string;
  revision: number;
  title?: string;
  status?: string;
  at?: number;
  steps?: Array<{ text?: string; status?: string }>;
}

function planOf(d: FeedPlan): Plan {
  return {
    revision: d.revision,
    run_id: d.run_id,
    ...(d.title ? { title: d.title } : {}),
    ...(d.status ? { status: d.status } : {}),
    steps: (d.steps ?? []).map((s) => ({ text: s.text ?? '', status: (STEP_STATUS.has(s.status ?? '') ? s.status : 'pending') as StepStatus, since: null })),
  };
}

function parseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Plans and the current tool per run, from the feed (agentd's run rows carry neither); `lost` after a feed reset or gap.
 *  `seq` is the snapshot's feed cursor; each new snapshot subscribes after its own. `runs`, the live runs' ids one per line, keeps
 *  only their plans. */
function useLive(seq: string | null, reload: (reset?: boolean) => void, lostAtStart: boolean, runs: string) {
  const [plans, setPlans] = useState<Record<string, Plan>>({});
  const [tools, setTools] = useState<RunTools>({});
  const [lost, setLost] = useState(lostAtStart);
  const again = useRef(reload);
  again.current = reload;

  useEffect(() => {
    const keep = new Set(runs.split('\n'));
    setPlans((p) => (Object.keys(p).every((k) => keep.has(k)) ? p : Object.fromEntries(Object.entries(p).filter(([k]) => keep.has(k)))));
  }, [runs]);

  useEffect(() => {
    if (seq == null) return;
    const onFeed = (e: StreamEvent) => {
      if (e.event === 'plan') {
        const d = parseJson<FeedPlan>(e.data);
        if (!d) return;
        setPlans((p) => ((p[d.run_id]?.revision ?? -1) > d.revision ? p : { ...p, [d.run_id]: planOf(d) }));
        setLost(false);
      } else if (e.event === 'agent_item') setTools((t) => toolsAfter(t, e.data));
      else if (RELOAD_ON.has(e.event) || (e.event === 'session' && parseJson<{ kind?: string }>(e.data)?.kind === 'state')) again.current();
    };
    return getBridge().feed.subscribe(
      onFeed,
      () => {
        // Reset or gap: plans are not replayed, so rows fall back to their state until the next plan event.
        setPlans({});
        setTools({});
        setLost(true);
        again.current(true);
      },
      seq,
    );
  }, [seq]);

  return { plans, tools, lost };
}

/** A failed read carries its short Chinese reason, which the sections and the page top show as is. */
const said = <T>(read: () => Promise<T>) => () =>
  read().catch((e: unknown) => {
    throw new Error(errText(e), { cause: e });
  });

/** `demo=kernel-off` reads the settings mock's signed-out kernel; only the fake bridge honours it. */
const runtimeDemo = (demo: string | null) => (demo === 'kernel-off' ? 'logged-out' : null);

export interface OverviewScope {
  snapshot: boolean;
  running: boolean;
  brief: boolean;
}

const FULL: OverviewScope = { snapshot: true, running: true, brief: true };

/**
 * The overview's section reads (load.ts) plus the feed. Each section has its own query and shows as soon as it answers;
 * 待处理 reads `/agent/snapshot` alone. `state=loading` never reads (skeletons); `state=error` lets the first snapshot read
 * land and fails the refresh after it, so 待处理 shows its last data as stale, as a real failed refresh does.
 * `scope` lets Home read snapshot/running work from the plug-ins that own them even while 每日简报 is off.
 */
export function useOverview(demo: string | null, state: DemoState | null, scope: OverviewScope = FULL) {
  const client = useQueryClient();
  const failRefresh = useRef(false);
  const { brief: briefOn, snapshot: snapshotOn, running: runningOn } = scope;
  const core = { enabled: state !== 'loading', staleTime: Number.POSITIVE_INFINITY } as const;
  const once = { ...core, enabled: core.enabled && briefOn };
  // The reads a feed event changes share this key prefix; a feed reset re-reads all overview queries.
  const all = useMemo(() => ['overview', demo], [demo]);
  const work = useMemo(() => ['overview', demo, 'work'], [demo]);
  // The pages' clocks (useNow) start from the snapshot's `now`: a page that mounts reads it again rather than start from a cached one.
  const q = useQuery<SnapshotRead, Error>({ queryKey: [...work, 'snapshot'], queryFn: said(() => readSnapshot(demo, demo === 'fail' || failRefresh.current)), ...core, enabled: core.enabled && snapshotOn, refetchOnMount: 'always' });
  const plugins = usePlugins();
  const runOn = { sessions: plugins.coding_sessions, runs: plugins.personal_agent };
  const running = useQuery<RunningRead, Error>({
    queryKey: [...work, 'running', runOn.sessions, runOn.runs],
    queryFn: said(() => readRunning(runOn)),
    ...core,
    enabled: core.enabled && runningOn && (runOn.sessions || runOn.runs),
  });
  const role = useQuery<RoleRead, Error>({ queryKey: ['overview', demo, 'role'], queryFn: said(() => readRole(demo)), ...core });
  const day = useQuery<WireDaySegments, Error>({ queryKey: ['overview', demo, 'day'], queryFn: said(() => readDay(demo, clock())), ...once, refetchInterval: () => (document.hidden ? false : REFRESH_MS) });
  const bq = useQuery<OverviewBrief, Error>({ queryKey: ['overview', demo, 'brief'], queryFn: said(() => loadBrief(clock())), ...once, refetchInterval: () => (document.hidden ? false : REFRESH_MS) });
  const kernel = useKernelRead(runtimeDemo(demo), runtimeOf);
  const { refetch } = q;
  useEffect(() => {
    if (state !== 'error' || !q.isSuccess || failRefresh.current) return;
    failRefresh.current = true;
    void refetch();
  }, [state, q.isSuccess, refetch]);

  // One read at a time; an event that lands during a read asks for one more after it.
  const busy = useRef(false);
  const dirty = useRef(false);
  const full = useRef(false);
  const reload = useCallback(
    (reset = false) => {
      dirty.current = true;
      if (reset) full.current = true;
      if (busy.current) return;
      busy.current = true;
      void (async () => {
        while (dirty.current) {
          const queryKey = full.current ? all : work;
          // A read already under way started before the event: wait for it, then read again.
          const wait = client.isFetching({ queryKey, type: 'active' }) > 0;
          dirty.current = wait;
          if (!wait) full.current = false;
          // Variants no one reads now are marked stale and read when they come back.
          await Promise.all([
            client.invalidateQueries({ queryKey, refetchType: 'active' }, { cancelRefetch: false }),
            // 每日简报's figures for today count the same tasks, requests and reminders.
            client.invalidateQueries({ queryKey: ['brief', 'day', dayKey(clock())], refetchType: 'active' }, { cancelRefetch: false }),
          ]);
        }
        busy.current = false;
      })();
    },
    [all, client, work],
  );

  // A disabled query still returns what it cached while it was on.
  const data = useMemo(() => {
    const parts = {
      snapshot: snapshotOn ? q.data : undefined,
      running: runningOn ? running.data : undefined,
      runningError: running.error?.message,
      role: role.data,
      day: briefOn ? day.data : undefined,
      dayError: day.error?.message,
    };
    const s = withRuntime(overviewOf(parts), kernel.data);
    return state === 'empty' ? emptyWork(s) : sparseDemo(demo) ? sparseWork(s) : s;
  }, [snapshotOn, runningOn, briefOn, q.data, running.data, running.error, role.data, day.data, day.error, kernel.data, state, demo]);
  const runIds = Object.values(data.active_runs).map((r) => r.run_id).join('\n');
  const live = useLive(snapshotOn && q.data ? data.seq : null, reload, demo === 'plan-lost', runIds);
  const brief = useMemo(() => {
    const b = briefOn ? bq.data : undefined;
    if (!b) return b;
    if (state === 'empty') return { episodes: [], convs: [] };
    return sparseDemo(demo) ? sparseBrief(b) : b;
  }, [briefOn, bq.data, state, demo]);
  const activeRuns = useMemo(() => {
    const out: Record<string, ActiveRun> = {};
    for (const [k, r] of Object.entries(data.active_runs)) {
      const tool = toolOf(live.tools, r.run_id);
      out[k] = { ...r, plan: live.plans[r.run_id] ?? r.plan, ...(tool ? { tool, state: 'running_tool' as const } : {}) };
    }
    return out;
  }, [data, live.plans, live.tools]);
  return { q, reads: { running, role, day, brief: bq }, data, brief, activeRuns, lost: live.lost };
}
