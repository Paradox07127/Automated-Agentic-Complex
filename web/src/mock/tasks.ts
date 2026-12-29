import type { WireRun, WireRunItem, WireWork } from '../domain';
import { atS, NOW, TASKS, WIRE_INTERACTIONS, WIRE_ITEMS, WIRE_RUNS, WIRE_SESSIONS, WIRE_TASK_RUN_IDS, WIRE_WORK, work } from './fixtures';
import { CODE_DONE, CODE_FAILED, S_C07A, T1, T3, T4, T6 } from './fixtures/ids';
import type { MockResponse, MockRoute } from './types';
import { bad, obj, ok } from './respond';
import { hashQuery } from '../ui/pageQuery';

// Task page endpoints in agentd's shapes (http.py, server.py). `state=error` and `demo=code-ended` in the
// page URL pick a demo.

const NOW_S = NOW / 1000;

/** own.py `manage`: PUT /sessions/<own id> with {expected_version, …}; the fixture row is not changed, so every demo write starts from revision 1. */
const ownSession = (id: string | undefined) => WIRE_SESSIONS.find((x) => x.own && x.session_id === id) as Extract<(typeof WIRE_SESSIONS)[number], { own: true }> | undefined;

/** What `result` a finished task run stores (store.py finish: `{error, failure}`, or what it wrote and what is missing). */
const RESULTS: Record<string, unknown> = {
  'run-0f11': { error: 'scope_revoked', failure: { code: 'unknown' } },
  'run-5b20': { ok: true, artifacts: [], missing: [] },
  'run-71a2': { ok: true, artifacts: [], missing: [] },
};
const RUNS: WireRun[] = WIRE_RUNS.map((r) => (RESULTS[r.run_id] ? { ...r, result: RESULTS[r.run_id] } : r));

const planOf = (taskId: string) => (TASKS.find((t) => t.id === taskId)?.steps ?? []).map((s) => ({ text: s.text, status: s.status }));

/** The plan item a run keeps (runtime.py plan sink): the steps the fixtures' tasks show. */
const PLAN_RUN: Record<string, string> = { [T1]: 'run-8d03', [T3]: 'run-9c1e', [T4]: 'run-5b20', [T6]: 'run-0f11' };
function planItem(taskId: string, runId: string): WireRunItem | null {
  const steps = planOf(taskId);
  const run = RUNS.find((r) => r.run_id === runId);
  if (steps.length === 0 || !run) return null;
  const status = steps.every((s) => s.status === 'completed') ? 'completed' : 'in_progress';
  const text = steps.map((s) => s.text).join('\n');
  // runtime.py numbers items from 1; the plan takes the next seq when it is first published.
  const seq = (WIRE_ITEMS[runId]?.length ?? 0) + 1;
  return { run_id: runId, item_id: `${runId}:plan`, seq, kind: 'plan', phase: null, status, name: null, summary: text.slice(0, 200), text: '', parent_item_id: null, created_at: run.started_at, updated_at: run.ended_at ?? NOW_S, steps };
}
const itemsOf = (runId: string): WireRunItem[] | null => {
  if (!RUNS.some((r) => r.run_id === runId)) return null;
  const task = Object.keys(PLAN_RUN).find((k) => PLAN_RUN[k] === runId);
  const plan = task ? planItem(task, runId) : null;
  return [...(WIRE_ITEMS[runId] ?? []), ...(plan ? [plan] : [])];
};

/** The page's work; `demo=code-ended` adds two ended coding tasks, the last that ended. */
function listed(): WireWork[] {
  if (hashQuery().get('demo') !== 'code-ended') return WIRE_WORK;
  const first = WIRE_WORK.findIndex((w) => w.ended_at !== null);
  const folder = '/Users/me/demo-app/app';
  return [
    ...WIRE_WORK.slice(0, first),
    work({ id: CODE_DONE, engine: 'codex', folder, title: '给快速输入加「这一轮不记」开关', state: 'done', created_at: atS(13, 40), ended_at: atS(13, 58) }),
    work({ id: CODE_FAILED, engine: 'claude', folder, title: '修 Supervisor 端口冲突重试', state: 'failed', created_at: atS(11, 20), ended_at: atS(11, 41) }),
    ...WIRE_WORK.slice(first),
  ];
}
/** One piece of it, answered by `reply`, or agentd's 404. */
const onWork = (reply: (w: WireWork, body: Record<string, unknown>) => MockResponse): MockRoute['handler'] => ({ params, body }) => {
  const found = listed().find((w) => w.id === params.id);
  return found ? reply(found, obj(body)) : bad('unknown_work', 404);
};

const OPENING = '我把 10 月的账单按类别汇总成一张表。我猜你只看个人开销，要报销的先不算。';

/** Coding session transcript (own.py lines). */
const LINES: Record<string, string[]> = {
  [S_C07A]: ['读取 Sources/CompanionCore/HostLink.swift', '运行 swift test --filter HostLinkTests（42 通过，1 失败）', '修改 reconnect()：心跳超时从 1.5 s 放宽到 3 s', '待批准：修改 HostLink.swift、运行 swift test'],
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/work', handler: ({ query }) => {
    if (hashQuery().get('state') === 'error') return bad('internal_error', 500);
    const conversation = query.get('conversation_id');
    return ok({ work: listed().filter((w) => conversation === null || w.conversation_id === conversation), next_cursor: null });
  } },
  { method: 'POST', path: '/work', handler: () => ok({ id: NOW.toString(16).padStart(32, '0') }, 202) },
  { method: 'GET', path: '/work/:id/steps', handler: onWork((w) => {
    const runIds = WIRE_TASK_RUN_IDS[w.id] ?? [];
    const last = RUNS.find((r) => r.run_id === runIds[0]);
    const result = obj(last?.result);
    return ok({ run_ids: runIds, opening: w.engine === null && w.ended_at === null ? OPENING : null, steps: planOf(w.id), failed: last?.state === 'failed' ? { error: result.error ?? null, failure: result.failure ?? null } : null });
  }) },
  { method: 'POST', path: '/work/:id/send', handler: onWork((w) => ok({ id: w.id, sent: w.ended_at === null ? 'joined' : 'resumed' }, 202)) },
  { method: 'POST', path: '/work/:id/stop', handler: onWork((w) => ok({ id: w.id, stopped: w.ended_at === null }, 202)) },
  { method: 'POST', path: '/work/:id/opened', handler: onWork((w, body) => (w.files.some((f) => f.path === body.path) ? ok({ ok: true }) : bad('unknown_artifact', 404))) },
  { method: 'GET', path: '/agent/interactions', handler: () => ok({ requests: WIRE_INTERACTIONS }) },
  { method: 'GET', path: '/agent/runs', handler: () => ok({ runs: RUNS }) },
  {
    method: 'GET',
    path: '/agent/runs/:id/items',
    handler: ({ params }) => {
      const items = itemsOf(params.id ?? '');
      return items ? ok({ items }) : bad('unknown_run', 404);
    },
  },
  {
    method: 'GET',
    path: '/sessions/:id/lines',
    handler: ({ params, query }) => {
      const all = (LINES[params.id ?? ''] ?? []).map((text, i) => ({ seq: i + 1, role: 'assistant', text, ts: atS(14, 20 + i * 3) }));
      const after = Number(query.get('after') ?? 0);
      const lines = all.filter((l) => l.seq > after);
      return ok({ lines, next: lines.at(-1)?.seq ?? after });
    },
  },
  { method: 'POST', path: '/approvals/:id/decision', handler: () => ok({ ok: true }) },
  {
    method: 'POST',
    path: '/agent/interactions/:id/answer',
    handler: ({ params, body }) => {
      const q = WIRE_INTERACTIONS.find((x) => x.request_id === params.id);
        if (!q || obj(body).expected_version !== q.revision) return bad('interaction_version_changed', 409);
      return ok({ state: 'sent', run_id: 'run-8d04' }, 202);
    },
  },
  { method: 'POST', path: '/agent/interactions/:id/dismiss', handler: () => ok({ dismissed: true }) },
  { method: 'POST', path: '/sessions', handler: () => ok({ session_id: 'own:0f1e2d3c4b5a', state: 'accepted' }, 201) },
  {
    method: 'PUT',
    path: '/sessions/:id',
    handler: ({ params, body }) => {
      const s = ownSession(params.id);
      if (!s) return bad('unknown_session', 404);
      const { expected_version, ...fields } = obj(body);
      return expected_version === s.revision ? ok({ ...s, ...fields, revision: expected_version + 1 }) : bad('version_conflict', 409);
    },
  },
  { method: 'DELETE', path: '/sessions/:id', handler: ({ params }) => (ownSession(params.id) ? ok({ deleted: true }) : bad('unknown_session', 404)) },
];
