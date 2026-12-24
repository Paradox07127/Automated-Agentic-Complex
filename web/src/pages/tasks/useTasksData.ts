import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../bridge';
import { get, seg } from '../../bridge/agentd';
import type { SessionLinesResponse, WorkStepsResponse } from '../../bridge/agentd-routes.generated';
import { useRuntimePublic } from '../../data/runtime';
import { type RunTools, toolsAfter } from '../../data/runTools';
import { readRestOfWork, tasksPage, type TasksList } from '../../data/tasksBase';
import { usePlugins } from '../../shell/plugins';
import { fromRuntimePublic, runFailure, type PlanStep, type Task, type WireRuntimePublic } from '../../domain';
import type { FeedPlan } from './model';

/** The first page of work, then every other page in the background; `data` is the first page with the later pages last read after it, `key` the first's query key. */
export function useTasksList() {
  const qc = useQueryClient();
  const plugins = usePlugins();
  const on = { sessions: plugins.coding_sessions, agent: plugins.personal_agent };
  const page = tasksPage(on);
  const key = useMemo(() => page.queryKey, [on.sessions, on.agent]);
  const first = useQuery({ ...page, staleTime: Number.POSITIVE_INFINITY });
  const more = first.data?.next != null;
  const rest = useQuery({
    queryKey: [...key, 'rest'],
    queryFn: async () => {
      // A broad invalidate reads the first page alongside this one: wait for it, so the later pages join the new one; if it fails, they join the one held.
      const firstRead = qc.getQueryCache().find<TasksList>({ queryKey: key, exact: true });
      if (firstRead?.state.fetchStatus === 'fetching') await firstRead.fetch().catch(() => undefined);
      return readRestOfWork(qc.getQueryData<TasksList>(key)?.next ?? null);
    },
    enabled: more,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const later = more ? rest.data : undefined;
  // The first page can be the newer read: work it holds is not repeated from the later ones.
  const data = useMemo(() => {
    if (!first.data || !later) return first.data;
    const held = new Set(first.data.tasks.map((t) => t.id));
    return { ...first.data, tasks: [...first.data.tasks, ...later.filter((t) => !held.has(t.id))] };
  }, [first.data, later]);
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
  const d = await get<WorkStepsResponse>(`/work/${seg(taskId)}/steps`);
  return { runIds: d.run_ids, steps: planSteps(d.steps), failure: runFailure(d.failed) };
}

/** Only of her own work: a coding engine's has its session's lines instead. */
export function useTaskExtras(task: Pick<Task, 'id' | 'engine'>) {
  return useQuery({
    queryKey: ['task-extras', task.id],
    queryFn: () => loadTaskExtras(task.id),
    enabled: task.engine === null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** Display name of the selected role kernel (`/character/runtime`). */
export function useKernelName() {
  return useRuntimePublic({
    select: (w: WireRuntimePublic) => {
      const rt = fromRuntimePublic(w);
      return rt.runtimes.find((r) => r.id === rt.selected)?.name ?? null;
    },
    enabled: usePlugins().light_ai,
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

/** Events that change a piece of work, a pending item or a coding session. */
const BASE_EVENTS: ReadonlySet<string> = new Set(['work', 'agent_interaction', 'approval', 'session']);

/** `base`: a row may have changed; `all`: many may have, on any page, or events were missed; `extras`: an item of a run of the selected task arrived; `timed`: a reminder or work set for later changed. */
type FeedChange = 'base' | 'all' | 'extras' | 'timed';

function parseRecord(data: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(data));
  } catch {
    return null;
  }
}

/** The `/feed`'s live plans and tools by run id; `onChange` coalesces bursts into one read, and a burst during a read into one more read after it. `runs`: a piece of work changed since the last `base`, so its steps may have too. */
export function useTasksFeed(onChange: (what: FeedChange, runs: boolean) => unknown, isSelectedRun: (runId: string) => boolean): { plans: Record<string, FeedPlan>; tools: RunTools } {
  const [plans, setPlans] = useState<Record<string, FeedPlan>>({});
  const [tools, setTools] = useState<RunTools>({});
  const latest = useRef({ onChange, isSelectedRun });
  latest.current = { onChange, isSelectedRun };
  useEffect(() => {
    const due = new Set<FeedChange>();
    const reading = new Set<FeedChange>();
    const dirty = new Set<FeedChange>();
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
      const ran = runs;
      if (w === 'base') runs = false;
      void Promise.resolve(latest.current.onChange(w, ran)).finally(() => {
        if (!live) return;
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
        if (due.has('all')) due.delete('base');
        for (const w of due) read(w);
        due.clear();
      }, Math.min(300, since + 1000 - now));
    };
    const off = getBridge().feed.subscribe(
      ({ event, data }) => {
        const o = parseRecord(data);
        if (event === 'timed') return schedule('timed');
        const runId = o?.run_id;
        if (event === 'plan' && typeof runId === 'string' && Array.isArray(o?.steps)) {
          const plan = { revision: o.revision as number, steps: planSteps(o.steps) };
          setPlans((p) => ((p[runId]?.revision ?? -1) > plan.revision ? p : { ...p, [runId]: plan }));
        } else if (event === 'agent_item') {
          setTools((t) => toolsAfter(t, data));
          if (typeof runId === 'string' && latest.current.isSelectedRun(runId)) schedule('extras');
        } else if (BASE_EVENTS.has(event) && !(event === 'session' && o?.kind === 'line')) {
          // A transcript line changes no row; useSessionLines reads it.
          runs ||= event === 'work';
          // `work` with no id: the user took back words, a chat, the history or a folder.
          schedule(event === 'work' && o?.id == null ? 'all' : 'base');
        }
      },
      () => {
        // Events may have been missed.
        setTools({});
        setPlans({});
        schedule('all');
        schedule('timed');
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
