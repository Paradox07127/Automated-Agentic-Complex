import { useEffect, useMemo, useRef, useState } from 'react';
import { replaceEqualDeep, useQuery, useQueryClient } from '@tanstack/react-query';
import { asObject } from '../../../../protocol/ui-bridge/values.mts';
import { getBridge } from '../../bridge';
import { get, seg } from '../../bridge/agentd';
import { useRuntimePublic } from '../../data/runtime';
import { type RunTools, toolsAfter } from '../../data/runTools';
import { joinLater, loadRestOfList, loadTasksList, type TasksListPage } from '../../data/tasksBase';
import i18next from '../../i18n';
import { usePlugins } from '../../shell/plugins';
import { chatRuns } from '../../shell/switches';
import {
  fromRun,
  fromRuntimePublic,
  fromStep,
  fromToolItem,
  isAgentdTask,
  runFailure,
  secToMs,
  type FileEffect,
  type Plan,
  type StepEvent,
  type StepStatus,
  type Task,
  type ToolItem,
  type WireRun,
  type WireRunItem,
  type WireRuntimePublic,
  type WireStep,
} from '../../domain';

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

/** workspace.py run_files row plus its run; GET /agent/tasks/{id}/files → {files} (a later run's row wins per path). */
interface WireTaskFile {
  path: string;
  op: FileEffect['op'];
  added: number | null;
  removed: number | null;
  run_id: string;
}

/** own.py session line; GET /sessions/{id}/lines → {lines, next}. */
interface WireSessionLine {
  seq: number;
  role: string;
  text: string;
  ts: number;
}

/** One run of the task with what its `result` says (store.py finish: `{error, failure}` or the checks of verify_run). */
interface RunOutcome {
  run_id: string;
  generation: number;
  state: string;
  started_at: number;
  ended_at: number | null;
  error: string | null;
  checks: { passed: number; total: number } | null;
}

export interface TaskExtras {
  steps: StepEvent[];
  tools: ToolItem[];
  files: FileEffect[];
  /** Latest plan item of the task's runs. */
  plan: Plan | null;
  runs: RunOutcome[];
  failure: { reason: string; fix?: string; detail?: string } | null;
  stepsFailed: boolean;
  /** `/steps` has a next page. */
  moreSteps: boolean;
  /** Items of runs that had ended before they were read, which no later read changes. */
  endedItems: Record<string, WireRunItem[]>;
}

const NONE: TaskExtras = { steps: [], tools: [], files: [], plan: null, runs: [], failure: null, stepsFailed: false, moreSteps: false, endedItems: {} };


function outcomeOf(w: WireRun): RunOutcome {
  const run = fromRun(w);
  const result = asObject(w.result);
  const checks = Array.isArray(result?.checks) ? (result.checks as unknown[]).map(asObject) : null;
  return {
    run_id: w.run_id,
    generation: w.generation,
    state: w.state,
    started_at: run.started_at,
    ended_at: run.ended_at,
    error: typeof result?.error === 'string' ? result.error : null,
    checks: checks && checks.length > 0 ? { passed: checks.filter((c) => c?.ok === true).length, total: checks.length } : null,
  };
}

/** A plan's steps as the page holds them: none has a start time yet. */
const planSteps = (steps: unknown[]) => (steps as Array<{ text: string; status: StepStatus }>).map((s) => ({ text: s.text, status: s.status, since: null }));

function planOf(items: readonly WireRunItem[]): Plan | null {
  const plans = items.filter((i) => i.kind === 'plan' && Array.isArray(i.steps)).sort((a, b) => a.updated_at - b.updated_at);
  const last = plans.at(-1);
  if (!last) return null;
  return { revision: plans.length, steps: planSteps(last.steps as unknown[]), run_id: last.run_id, status: last.status, at: secToMs(last.updated_at) };
}

/** Steps (`pages` pages of them), the tool and plan items of every run in them, files and the runs' results; `prev`, the last read of the same pages, lends its `endedItems`. */
export async function loadTaskExtras(task: Pick<Task, 'id'>, stepsFail: boolean, pages = 1, prev?: TaskExtras): Promise<TaskExtras> {
  if (!isAgentdTask(task.id)) return NONE;
  const id = seg(task.id);
  // `?fail=1` picks the mock's 404 demo; real agentd answers an unknown query with 400.
  const demo = stepsFail && !window.agenticComplex;
  const readSteps = async () => {
    const out: WireStep[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < pages; i += 1) {
      const page: { steps: WireStep[]; next_cursor: string | null } = cursor
        ? await get(`/agent/tasks/${id}/steps?cursor=${encodeURIComponent(cursor)}`)
        : demo
          ? await get(`/agent/tasks/${id}/steps?fail=1`)
          : await get(`/agent/tasks/${id}/steps`);
      out.push(...page.steps);
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    return { steps: out, more: cursor != null };
  };
  const [steps, files] = await Promise.allSettled([readSteps(), get<{ files: WireTaskFile[] }>(`/agent/tasks/${id}/files`)]);
  const wireSteps = steps.status === 'fulfilled' ? steps.value.steps : [];
  const runIds = [...new Set(wireSteps.flatMap((s) => (s.run_id ? [s.run_id] : [])))];
  const readRuns = Promise.allSettled([runIds.length > 0 ? get<{ runs: WireRun[] }>(`/agent/runs?${runIds.map((r) => `run_id=${encodeURIComponent(r)}`).join('&')}`) : { runs: [] }]);
  const kept = prev?.endedItems ?? {};
  // store.redact_items blanks an ended run's items and marks it delivery_revoked: lent items count only while this read's run is not marked.
  const unrevoked = readRuns.then(([x]) => new Set(x.status === 'fulfilled' ? x.value.runs.flatMap((w) => (w.delivery_revoked ? [] : [w.run_id])) : []));
  const items = await Promise.allSettled(
    runIds.map(async (r) => (kept[r] && (await unrevoked).has(r) ? { items: kept[r] } : get<{ items: WireRunItem[] }>(`/agent/runs/${seg(r)}/items`))),
  );
  // Ended when this read began, so these items are the run's last; a run that ends during a read may lack its final items.
  const endedBefore = new Set(prev?.runs.flatMap((r) => (r.ended_at != null ? [r.run_id] : [])) ?? []);
  const endedItems = Object.fromEntries(items.flatMap((x, k) => (x.status === 'fulfilled' && (kept[runIds[k]!] || endedBefore.has(runIds[k]!)) ? [[runIds[k]!, x.value.items]] : [])));
  const [runs] = await readRuns;
  const wireItems = items.flatMap((x) => (x.status === 'fulfilled' ? x.value.items : []));
  const taskRuns = runs.status === 'fulfilled' ? [...runs.value.runs].sort((a, b) => a.started_at - b.started_at) : [];
  // A call still open when its run ended was cut off: agentd stores it as it was, never as finished.
  const ended = new Set(taskRuns.flatMap((r) => (r.ended_at != null ? [r.run_id] : [])));
  const tools = items.flatMap((x, k) => (x.status === 'fulfilled' ? x.value.items.flatMap((i) => {
    const tool = fromToolItem(i);
    if (!tool) return [];
    return tool.status === 'in_progress' && ended.has(runIds[k]!) ? [{ ...tool, status: 'failed' as const }] : [tool];
  }) : []));
  return {
    steps: wireSteps.map(fromStep),
    tools,
    files: files.status === 'fulfilled' ? files.value.files.map((f) => ({ path: f.path, op: f.op, added: f.added, removed: f.removed })) : [],
    plan: planOf(wireItems),
    runs: taskRuns.map(outcomeOf),
    failure: runFailure(taskRuns.at(-1)),
    stepsFailed: steps.status === 'rejected',
    moreSteps: steps.status === 'fulfilled' && steps.value.more,
    endedItems,
  };
}

export function useTaskExtras(task: Pick<Task, 'id'> | null, stepsFail: boolean, retry: number, pages: number) {
  const qc = useQueryClient();
  const key = ['task-extras', task?.id ?? null, stepsFail, retry, pages];
  return useQuery({
    queryKey: key,
    queryFn: () => loadTaskExtras(task!, stepsFail, pages, qc.getQueryData<TaskExtras>(key)),
    enabled: task != null,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: (prev) => prev,
  });
}

/** Why an interrupted job stopped (`/agent/jobs/:id` result.reason: process_restarted, shutdown, plugin_off); null for any other task. */
export function useJobReason(task: Pick<Task, 'job_id' | 'status' | 'updated_at'>): string | null {
  return useQuery({
    // A resumed job keeps its job_id; updated_at tells a later interruption from the first.
    queryKey: ['job-reason', task.job_id, task.updated_at],
    queryFn: async () => {
      const reason = asObject((await get<{ result: unknown }>(`/agent/jobs/${seg(task.job_id!)}`)).result)?.reason;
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
export const SHOWN_LINES = 6;

interface SessionLines {
  lines: string[];
  /** own.py's cursor: the last seq read, for `?after=`. */
  next: number;
}

/** Read on open while the session runs (the caller passes null otherwise), then again on each `/feed` session line event past the read cursor, each time only the lines after the last. */
export function useSessionLines(sessionId: string | null, retry: number) {
  const qc = useQueryClient();
  const key = ['session-lines', sessionId, retry];
  // The highest seq announced before the first read landed: invalidating joins that read, whose answer may end before it.
  const announced = useRef(0);
  useEffect(() => {
    if (sessionId == null) return;
    announced.current = 0;
    const lineKey = ['session-lines', sessionId, retry];
    return getBridge().feed.subscribe(
      (e) => {
        if (e.event !== 'session') return;
        const o = parseRecord(e.data);
        if (o?.kind !== 'line' || o.session_id !== sessionId || typeof o.seq !== 'number') return;
        const had = qc.getQueryData<SessionLines>(lineKey);
        if (!had) announced.current = Math.max(announced.current, o.seq);
        if (o.seq > (had?.next ?? 0)) void qc.invalidateQueries({ queryKey: lineKey, exact: true });
      },
      () => {},
    );
  }, [qc, sessionId, retry]);
  const lines = useQuery({
    queryKey: key,
    queryFn: async (): Promise<SessionLines> => {
      // Only the lines after the last one read; agentd keeps none for an external session.
      const had = qc.getQueryData<SessionLines>(key);
      const after = had?.next ?? 0;
      const r = await get<{ lines: WireSessionLine[]; next: number }>(`/sessions/${seg(sessionId!)}/lines${after > 0 ? `?after=${after}` : ''}`);
      const lines = r.lines.map((l) => l.text);
      return { lines: [...(had?.lines ?? []), ...lines].slice(-SHOWN_LINES), next: r.next };
    },
    select: (d) => d.lines,
    enabled: sessionId != null,
    staleTime: Number.POSITIVE_INFINITY,
  });
  useEffect(() => {
    const lineKey = ['session-lines', sessionId, retry];
    const next = qc.getQueryData<SessionLines>(lineKey)?.next;
    if (next == null) return;
    const behind = next < announced.current;
    announced.current = 0;
    if (behind) void qc.invalidateQueries({ queryKey: lineKey, exact: true });
  }, [qc, sessionId, retry, lines.dataUpdatedAt]);
  return lines;
}

/** `/feed` plan event (runtime.py plan sink) as a Plan; null when the data is not one. */
function parsePlanEvent(data: string): (Plan & { run_id: string }) | null {
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return null;
  }
  const o = asObject(v);
  if (!o || typeof o.run_id !== 'string' || !Array.isArray(o.steps)) return null;
  return {
    revision: typeof o.revision === 'number' ? o.revision : 0,
    steps: planSteps(o.steps),
    run_id: o.run_id,
    ...(typeof o.title === 'string' ? { title: o.title } : {}),
    ...(typeof o.status === 'string' ? { status: o.status } : {}),
    ...(typeof o.at === 'number' ? { at: secToMs(o.at) } : {}),
  };
}

/** Events that change a task row, a pending item, a delivery, an approval or a coding session. */
const BASE_EVENTS: ReadonlySet<string> = new Set(['delivery', 'background_job', 'agent_interaction', 'approval', 'task', 'session']);

/** agent_run phases (runtime.py _emit) that happen inside a running run and change no row. */
const IN_RUN_PHASES: ReadonlySet<string> = new Set(['capabilities_checked', 'first_token', 'tool_started', 'tool_finished']);

/** agent_run phases after which runtime.py announces nothing more of the run. */
const END_PHASES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

type FeedChange = 'base' | 'extras' | 'reminders';

/** Subscribes to `/feed`: plans by run id, `base` when a row may change, `extras` when an item of a run of the selected task arrives, `reminders` when a reminder is set, re-armed or settled. */
/** `onTools` gets each change to the tool per run (toolsAfter); a feed reset or gap empties it and calls `onPlansGone()`, as plan events may have been missed; a run's end calls `onPlansGone(runId)`. */
export function watchTasksFeed(
  onPlan: (runId: string, plan: Plan) => void,
  onChange: (what: FeedChange) => void,
  isSelectedRun: (runId: string) => boolean,
  onTools: (next: (tools: RunTools) => RunTools) => void,
  onPlansGone: (runId?: string) => void,
): () => void {
  const phases = new Map<string, string>();
  return getBridge().feed.subscribe(
    (e) => {
      if (e.event === 'plan') {
        const p = parsePlanEvent(e.data);
        if (p) onPlan(p.run_id, p);
      } else if (e.event === 'session' && parseRecord(e.data)?.kind === 'line') {
        // A transcript line changes no row; useSessionLines reads it.
      } else if (BASE_EVENTS.has(e.event)) onChange('base');
      else if (e.event === 'commitment') onChange('reminders');
      // A coding task leaves 验证中 after its verify command, once its session has stopped changing; agentd announces the end here.
      else if (e.event === 'announce') {
        const kind = parseRecord(e.data)?.kind;
        if (typeof kind === 'string' && kind.startsWith('dispatch_')) onChange('base');
      } else if (e.event === 'agent_run') {
        const o = parseRecord(e.data);
        const runId = typeof o?.run_id === 'string' ? o.run_id : null;
        const phase = typeof o?.phase === 'string' ? (IN_RUN_PHASES.has(o.phase) ? 'running' : o.phase) : null;
        if (runId == null || phase == null) onChange('base');
        else if (END_PHASES.has(phase)) {
          phases.delete(runId);
          onPlansGone(runId);
          onChange('base');
        } else if (phases.get(runId) !== phase) {
          phases.set(runId, phase);
          onChange('base');
        }
      } else if (e.event === 'agent_item') {
        onTools((t) => toolsAfter(t, e.data));
        const runId = parseRecord(e.data)?.run_id;
        if (typeof runId === 'string' && isSelectedRun(runId)) onChange('extras');
      }
    },
    () => {
      onTools(() => ({}));
      onPlansGone();
      onChange('base');
    },
  );
}

function parseRecord(data: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(data));
  } catch {
    return null;
  }
}

/** Live plans by run id; `onChange` coalesces bursts into one read, and a burst during a read into one more read after it. */
export function useTasksFeed(onChange: (what: FeedChange) => unknown, isSelectedRun: (runId: string) => boolean): { plans: Record<string, Plan>; tools: RunTools } {
  const [plans, setPlans] = useState<Record<string, Plan>>({});
  const [tools, setTools] = useState<RunTools>({});
  const latest = useRef(onChange);
  latest.current = onChange;
  const selected = useRef(isSelectedRun);
  selected.current = isSelectedRun;
  useEffect(() => {
    const due = new Set<FeedChange>();
    const reading = new Set<FeedChange>();
    const dirty = new Set<FeedChange>();
    // Runs that ended: their plans go once a row read that began after the end lands, so the row has left 进行中 by then.
    const ended = new Set<string>();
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
      void Promise.resolve(latest.current(w)).finally(() => {
        if (live && gone.length > 0) setPlans((p) => (gone.some((r) => r in p) ? Object.fromEntries(Object.entries(p).filter(([r]) => !gone.includes(r))) : p));
        reading.delete(w);
        if (live && dirty.delete(w)) read(w);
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
    const off = watchTasksFeed(
      (runId, plan) => setPlans((p) => ((p[runId]?.revision ?? -1) > plan.revision ? p : { ...p, [runId]: plan })),
      schedule,
      (runId) => selected.current(runId),
      setTools,
      (runId) => {
        if (runId === undefined) setPlans({});
        else ended.add(runId);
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
