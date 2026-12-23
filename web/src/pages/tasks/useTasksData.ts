import { useEffect, useMemo, useRef, useState } from 'react';
import { replaceEqualDeep, useQuery, useQueryClient } from '@tanstack/react-query';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../bridge';
import { get, seg } from '../../bridge/agentd';
import type { AgentJobResponse, SessionLinesResponse } from '../../bridge/agentd-routes.generated';
import { useRuntimePublic } from '../../data/runtime';
import { type RunTools, toolsAfter } from '../../data/runTools';
import { joinLater, loadRestOfList, loadTasksList, type TasksListPage } from '../../data/tasksBase';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import { fromRuntimePublic, isAgentdTask, runFailure, type PlanStep, type Task, type WireRun, type WireRunItem, type WireRuntimePublic, type WireStep } from '../../domain';
import type { FeedPlan } from './model';

/** The first page of tasks and deliveries, then every other page in the background; `data` is the first page with the later pages last read after it, `key` the first's query key. */
export function useTasksList(roleFail: boolean, enabled: boolean, demo: string | null) {
  const qc = useQueryClient();
  const plugins = usePlugins();
  const on = { sessions: plugins.coding_sessions, agent: plugins.personal_agent };
  const key = useMemo(() => ['tasks-page', roleFail, demo, on.sessions, on.agent], [roleFail, demo, on.sessions, on.agent]);
  const first = useQuery({ queryKey: key, queryFn: () => loadTasksList(roleFail, on, demo), enabled, staleTime: Number.POSITIVE_INFINITY });
  const more = first.data != null && (first.data.next.tasks != null || first.data.next.deliveries != null);
  const rest = useQuery({
    queryKey: [...key, 'rest'],
    queryFn: async () => {
      // A broad invalidate reads the first page alongside this one: wait for it, so the later pages join the new one; if it fails, they join the one held.
      const firstRead = qc.getQueryCache().find<TasksListPage>({ queryKey: key, exact: true });
      if (firstRead?.state.fetchStatus === 'fetching') await firstRead.fetch().catch(() => undefined);
      const head = qc.getQueryData<TasksListPage>(key);
      return head ? loadRestOfList(head, roleFail, demo) : Promise.reject(new Error(i18next.t('tasks:data.noFirstPage')));
    },
    enabled: enabled && more,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const joined = more ? rest.data : undefined;
  // A first page read after the later pages takes them over until they are read again from it.
  // Structural sharing hands back a copy of `later.head`, so it is compared by content; a rebuild would drop patchDelivery's revisions.
  const data = useMemo(
    () => (first.data && joined?.later ? (replaceEqualDeep(first.data.wire, joined.later.head) === first.data.wire ? joined : joinLater(first.data, joined.later)) : first.data),
    [first.data, joined],
  );
  return { key, first, rest: more ? rest : null, data };
}

/** What the detail adds to a task's row. */
export interface TaskExtras {
  runIds: string[];
  /** The newest plan its runs wrote. */
  steps: PlanStep[];
  /** Why the last run failed. */
  failure: ReturnType<typeof runFailure>;
}

/** A plan's steps as the page holds them: none has a start time yet. */
const planSteps = (steps: unknown) => (steps as PlanStep[]).map((s) => ({ text: s.text, status: s.status, since: null }));

export async function loadTaskExtras(taskId: string): Promise<TaskExtras> {
  const { steps } = await get<{ steps: WireStep[] }>(`/agent/tasks/${seg(taskId)}/steps`);
  const runIds = [...new Set(steps.flatMap((s) => (s.run_id ? [s.run_id] : [])))];
  if (runIds.length === 0) return { runIds, steps: [], failure: null };
  const { runs } = await get<{ runs: WireRun[] }>(`/agent/runs?${runIds.map((r) => `run_id=${encodeURIComponent(r)}`).join('&')}`);
  const newest = [...runs].sort((a, b) => b.started_at - a.started_at);
  let plan: WireRunItem | undefined;
  for (const r of newest) {
    // A run whose items cannot be read still leaves the failure of the last one to show.
    const { items } = await get<{ items: WireRunItem[] }>(`/agent/runs/${seg(r.run_id)}/items`).catch(() => ({ items: [] }));
    plan = items.filter((i) => i.kind === 'plan' && i.steps).sort((a, b) => b.updated_at - a.updated_at)[0];
    if (plan) break;
  }
  return { runIds, steps: planSteps(plan?.steps ?? []), failure: runFailure(newest[0]) };
}

export function useTaskExtras(task: Pick<Task, 'id'>) {
  return useQuery({
    queryKey: ['task-extras', task.id],
    queryFn: () => loadTaskExtras(task.id),
    enabled: isAgentdTask(task.id),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Why an interrupted job stopped (`/agent/jobs/:id` result.reason: process_restarted, shutdown, plugin_off); null for any other task. */
export function useJobReason(task: Pick<Task, 'job_id' | 'status' | 'updated_at'>): string | null {
  return useQuery({
    // A resumed job keeps its job_id; updated_at tells a later interruption from the first.
    queryKey: ['job-reason', task.job_id, task.updated_at],
    queryFn: async () => {
      const reason = asObject((await get<AgentJobResponse>(`/agent/jobs/${seg(task.job_id!)}`)).result)?.reason;
      return typeof reason === 'string' ? reason : null;
    },
    enabled: task.status === 'interrupted' && task.job_id != null,
    staleTime: Number.POSITIVE_INFINITY,
  }).data ?? null;
}

/** Display name of the selected role kernel (`/character/runtime`). */
export function useKernelName() {
  return useRuntimePublic({
    select: (w: WireRuntimePublic) => {
      const rt = fromRuntimePublic(w);
      return rt.runtimes.find((r) => r.id === rt.selected)?.name ?? null;
    },
    enabled: chatRuns(usePlugins()),
  });
}

/** How many of a coding session's last lines the detail shows, and all the page keeps of them. */
const SHOWN_LINES = 6;

interface SessionLines {
  lines: string[];
  /** own.py's cursor: the last seq read, for `?after=`. */
  next: number;
}

/** Read on open while the session runs (the caller passes null otherwise), then again on each `/feed` session line event past the read cursor, each time only the lines after the last. */
export function useSessionLines(sessionId: string | null) {
  const qc = useQueryClient();
  const key = useMemo(() => ['session-lines', sessionId], [sessionId]);
  // The highest seq announced: invalidating joins a first read in flight, whose answer may end before it.
  const announced = useRef(0);
  useEffect(() => {
    if (sessionId == null) return;
    announced.current = 0;
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'session') return;
        const o = parseRecord(e.data);
        if (o?.kind !== 'line' || o.session_id !== sessionId) return;
        announced.current = o.seq as number;
        if (announced.current > (qc.getQueryData<SessionLines>(key)?.next ?? 0)) void qc.invalidateQueries({ queryKey: key, exact: true });
      },
      () => void qc.invalidateQueries({ queryKey: key, exact: true }),
    );
  }, [qc, sessionId, key]);
  return useQuery({
    queryKey: key,
    queryFn: async () => {
      let { lines, next } = qc.getQueryData<SessionLines>(key) ?? { lines: [], next: 0 };
      let read: SessionLinesResponse;
      do {
        read = await get<SessionLinesResponse>(`/sessions/${seg(sessionId!)}/lines${next > 0 ? `?after=${next}` : ''}`);
        lines = [...lines, ...read.lines.map((l) => l.text)].slice(-SHOWN_LINES);
        next = read.next;
      } while (read.lines.length > 0 && next < announced.current);
      return { lines, next };
    },
    select: (d) => d.lines,
    enabled: sessionId != null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Events that change a task row, a pending item, a delivery, an approval or a coding session. */
const BASE_EVENTS: ReadonlySet<string> = new Set(['delivery', 'background_job', 'agent_interaction', 'approval', 'task', 'session']);

/** Those of them that start, step or end no run, so no schedule and no steps change with them. */
const NO_RUN: ReadonlySet<string> = new Set(['delivery', 'agent_interaction', 'approval', 'task']);

/** agent_run phases (runtime.py _emit) that happen inside a running run and change no row. */
const IN_RUN_PHASES: ReadonlySet<unknown> = new Set(['capabilities_checked', 'first_token', 'tool_started', 'tool_finished']);

/** agent_run phases after which runtime.py announces nothing more of the run. */
const END_PHASES: ReadonlySet<unknown> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** `base`: a row may have changed; `extras`: an item of a run of the selected task arrived; `reminders`: one was set, went off or was settled. */
type FeedChange = 'base' | 'extras' | 'reminders';

function parseRecord(data: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(data));
  } catch {
    return null;
  }
}

/** The `/feed`'s live plans and tools by run id; `onChange` coalesces bursts into one read, and a burst during a read into one more read after it. `runs`: a run may have started, stepped or ended since the last `base`. */
export function useTasksFeed(onChange: (what: FeedChange, runs: boolean) => unknown, isSelectedRun: (runId: string) => boolean): { plans: Record<string, FeedPlan>; tools: RunTools } {
  const [plans, setPlans] = useState<Record<string, FeedPlan>>({});
  const [tools, setTools] = useState<RunTools>({});
  const latest = useRef({ onChange, isSelectedRun });
  latest.current = { onChange, isSelectedRun };
  useEffect(() => {
    const due = new Set<FeedChange>();
    const reading = new Set<FeedChange>();
    const dirty = new Set<FeedChange>();
    // Runs that ended: their plans go once a row read that began after the end lands, so the row has left 进行中 by then.
    const ended = new Set<string>();
    const phases = new Map<string, unknown>();
    let runs = false;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let since = 0;
    const read = (w: FeedChange) => {
      if (reading.has(w)) {
        dirty.add(w);
        return;
      }
      reading.add(w);
      const gone = w === 'base' ? [...ended] : [];
      for (const r of gone) ended.delete(r);
      const ran = runs;
      if (w === 'base') runs = false;
      void Promise.resolve(latest.current.onChange(w, ran)).finally(() => {
        if (!live) return;
        if (gone.length > 0) setPlans((p) => Object.fromEntries(Object.entries(p).filter(([r]) => !gone.includes(r))));
        reading.delete(w);
        if (dirty.delete(w)) read(w);
      });
    };
    const schedule = (what: FeedChange) => {
      due.add(what);
      const now = Date.now();
      if (timer === undefined) since = now;
      clearTimeout(timer);
      // 300 ms of quiet, but at most 1 s after the burst's first event, so a steady stream (a reply's deltas) cannot hold the reads back.
      timer = setTimeout(() => {
        timer = undefined;
        for (const w of due) read(w);
        due.clear();
      }, Math.min(300, since + 1000 - now));
    };
    const off = getBridge().feed.subscribe(
      ({ event, data }) => {
        const o = parseRecord(data);
        // One that goes off is announced; its `commitment` event waits until it is settled.
        if (event === 'commitment' || (event === 'announce' && (o?.kind === 'reminder_due' || o?.kind === 'reminder_missed'))) return schedule('reminders');
        const runId = o?.run_id;
        if (event === 'plan' && typeof runId === 'string' && Array.isArray(o?.steps)) {
          const plan = { revision: o.revision as number, steps: planSteps(o.steps) };
          setPlans((p) => ((p[runId]?.revision ?? -1) > plan.revision ? p : { ...p, [runId]: plan }));
        } else if (event === 'agent_item') {
          setTools((t) => toolsAfter(t, data));
          if (typeof runId === 'string' && latest.current.isSelectedRun(runId)) schedule('extras');
        } else if (event === 'agent_run' && typeof runId === 'string') {
          const phase = IN_RUN_PHASES.has(o?.phase) ? 'running' : o?.phase;
          if (END_PHASES.has(phase)) {
            phases.delete(runId);
            ended.add(runId);
            runs = true;
            schedule('base');
          } else if (phases.get(runId) !== phase) {
            phases.set(runId, phase);
            runs = true;
            schedule('base');
          }
        }
        // A transcript line changes no row; useSessionLines reads it. A coding task leaves 验证中 after its verify command, once
        // its session has stopped changing: agentd announces that end as `dispatch_…`.
        else if (event === 'announce' ? String(o?.kind).startsWith('dispatch_') : BASE_EVENTS.has(event) && !(event === 'session' && o?.kind === 'line')) {
          runs ||= !NO_RUN.has(event);
          schedule('base');
        }
      },
      () => {
        // Events may have been missed.
        setTools({});
        setPlans({});
        runs = true;
        schedule('base');
        schedule('reminders');
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
      off();
    };
  }, []);
  return { plans, tools };
}
