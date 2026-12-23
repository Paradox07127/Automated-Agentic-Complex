import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { seg } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { DOUBLE_CLICK_MS } from '../../src/features/approval/ApprovalCard';
import { fromDelivery, fromGoal, type Delivery } from '../../src/domain';
import { APPROVALS, atS, NOW, pick, QUESTIONS, TASKS, WIRE_DELIVERIES, WIRE_GOALS, WIRE_TASK_ROWS } from '../../src/mock/fixtures';
import { A1, A2, DLV_T1_V2, Q1, S_C07A, S_5E10, T1, T2, T3, T5, T6 } from '../../src/mock/fixtures/ids';
import { resetSchedules } from '../../src/mock/schedules';
import type { WireSchedule } from '../../src/domain/schedules';
import { TasksPage } from '../../src/pages/tasks/Page';
import type { TasksBase, TasksListPage } from '../../src/data/tasksBase';
import { setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';
import { createTasksActions, NATIVE_OFF } from '../../src/pages/tasks/actions';
import { Artifacts } from '../../src/pages/tasks/Artifacts';
import { draftProblem, submitDraft } from '../../src/pages/tasks/create';
import { newDraft, type EditDraft } from '../../src/pages/tasks/draft';
import { deriveView, emptyLocal, pendingOf, type TasksView } from '../../src/pages/tasks/model';
import { REST_GAP_MS, useTaskDesk } from '../../src/pages/tasks/useTaskDesk';
import { loadTaskExtras, useTasksFeed, useTasksList, watchTasksFeed } from '../../src/pages/tasks/useTasksData';
import { ToastHost } from '../../src/shell/toast';
import { actionDeps, mountDetailIn } from './taskDetailMount';

const GOALS = WIRE_GOALS.map(fromGoal);

type Call = { method: string; path: string; body: unknown };

/** Fake bridge with the normal mock; `override(method, path)` may answer instead. Returns the sent requests. */
function install(override: (method: string, path: string, body: unknown) => AgentdResponse<unknown> | null = () => null) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const real = bridge.agentd.request.bind(bridge.agentd);
  const calls: Call[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    calls.push({ method, path, body });
    return (override(method, path, body) ?? (await real(method, path, body))) as never;
  });
  window.agenticComplex = bridge;
  return { bridge, calls };
}

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  pluginsReset();
});

/** The whole tasks page at `/tasks?still=1<search>`, its feeds quiet unless `feed` takes the subscriptions; the bottom bar renders in place. */
function mountPage(bridge: ReturnType<typeof createFakeBridge>, search: string, feed: (on: (e: StreamEvent) => void) => void = () => {}) {
  resetSchedules();
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
    feed(on);
    return () => {};
  });
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  const root = createRootRoute({
    component: () => (
      <>
        <TasksPage />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/tasks?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const SCOPE = '5c0be1f2a3d4e5f60718293a4b5c6d7e';
const NOW_S = NOW / 1000;
const SCHED: WireSchedule = {
  schedule_id: 'schedule-9',
  title: '周报汇总',
  instruction: '汇总本周资料',
  trigger: { kind: 'session_done', target: null, project: null },
  enabled: false,
  created_from: 'user',
  conversation_id: null,
  scope_id: SCOPE,
  next_run_at: null,
  last_run_at: NOW_S - 600,
  last_job_id: null,
  last_error: 'scope_revoked',
  created_at: NOW_S - 86_400,
  updated_at: NOW_S - 600,
  accepted_at: NOW_S - 86_400,
};
const listed = (s: WireSchedule = SCHED) => ({ status: 200, body: { schedules: [s] } });
const runBtn = () => screen.findByRole('button', { name: '立即运行' });
const off = (el: HTMLElement) => el.getAttribute('aria-disabled') === 'true';

const hexOf = (id: string) => id.slice(id.indexOf(':') + 1);
const delivery = (id: string): Delivery => fromDelivery(WIRE_DELIVERIES.find((d) => d.delivery_id === id)!);

function view(): TasksView {
  const deliveries = WIRE_DELIVERIES.map(fromDelivery);
  const base: TasksBase = { tasks: TASKS, deliveries, sessions: [], approvals: APPROVALS, questions: QUESTIONS, goals: GOALS, activeRuns: {}, roleMissing: false };
  base.sessions = [
    { id: S_C07A, task_id: T2, kind: 'code', own: true, target: 'codex', display_session: null, agent: 'Codex', title: 'companion', state: 'running', since: NOW, started_at: NOW, cwd: '~/demo-app/app' },
    { id: S_5E10, task_id: T5, kind: 'ext', own: false, target: 'claude', display_session: S_5E10, agent: 'Claude Code', title: 'demo-app', state: 'running', since: NOW, started_at: null, cwd: '~/demo-app' },
  ];
  return deriveView(base, emptyLocal());
}

const deps = (v: TasksView = view()) => actionDeps(v);

const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

/** One task's detail on the tasks page, over the fixture view. */
function mountDetail(id: string, v: TasksView = view()) {
  mountDetailIn(v, pick(v.tasks, id));
  render(<ToastHost />);
}

const noop = () => {};
const files = (arts: Delivery['artifacts'], over: Partial<Parameters<typeof Artifacts>[0]> = {}) =>
  render(<Artifacts delivery={{ ...delivery(DLV_T1_V2), artifacts: arts }} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} {...over} />);

describe('tasks: stop goes to the route of the task source', () => {
  it('role job → /agent/jobs/{hex}/cancel {}; own coding session → /sessions/{id}/interrupt with no body', async () => {
    const { calls } = install();
    const d = deps();
    await createTasksActions(d).stopNow([T1, T2]);
    expect(writes(calls)).toEqual([
      { method: 'POST', path: `/agent/jobs/${hexOf(T1)}/cancel`, body: {} },
      { method: 'POST', path: `/sessions/${S_C07A}/interrupt`, body: undefined },
    ]);
    expect(d.reload).toHaveBeenCalled();
    expect(String(d.push.mock.calls[0]?.[0])).toContain('已停止');
  });
});

describe('tasks: stop on the page', () => {
  it('a confirmed stop holds 停止任务 busy until agentd answers', async () => {
    pluginsOn('personal_agent', 'coding_sessions');
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    let land: ((r: AgentdResponse<unknown>) => void) | null = null;
    const { bridge } = install((m, p) => (m === 'POST' && p.endsWith('/interrupt') ? (new Promise((r) => (land = r)) as never) : null));
    mountPage(bridge, `&sel=${encodeURIComponent(T2)}`);
    const bar = await screen.findByRole('group', { name: '任务操作' });
    fireEvent.click(await within(bar).findByRole('button', { name: '停止任务' }));
    const ask = await screen.findByRole('dialog');
    fireEvent.click(within(ask).getAllByRole('button').at(-1)!);
    await waitFor(() => expect(land).not.toBeNull());
    expect(within(bar).getByRole('button', { name: '停止任务' }).getAttribute('aria-busy')).toBe('true');
    await act(async () => land!({ status: 200, body: {} }));
    await waitFor(() => expect(within(screen.getByRole('group', { name: '任务操作' })).queryByRole('button', { name: '停止任务', busy: true })).toBeNull());
  });
});

describe('tasks: the time a stop and a decision record', () => {
  const desk = async () => {
    pluginsOn('personal_agent', 'coding_sessions');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    install();
    const client = createQueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const d = renderHook(() => useTaskDesk(null, null, () => null, () => {}), { wrapper });
    await waitFor(() => expect(d.result.current.view?.tasks.some((t) => t.id === T2)).toBe(true));
    // 25 s after the page clock last ticked.
    clock.mockReturnValue(NOW + 25_000);
    return d;
  };

  it('a stop is recorded at the time it was made, not at the last page clock tick', async () => {
    const d = await desk();
    await act(() => d.result.current.actions!.stopNow([T2]));
    expect(d.result.current.view?.stopped[T2]).toBe(NOW + 25_000);
  });

  it("an accepted delivery shows agentd's decision time once the snapshot carries it", () => {
    const v2 = delivery(DLV_T1_V2);
    const base: TasksBase = { tasks: TASKS, deliveries: [{ ...v2, state: 'accepted', decided_at: NOW - 5_000 }], sessions: [], approvals: [], questions: [], goals: [], activeRuns: {}, roleMissing: false };
    const v = deriveView(base, { ...emptyLocal(), decided: { [DLV_T1_V2]: { state: 'accepted', at: NOW } } });
    expect(v.deliveries[0]?.decided_at).toBe(NOW - 5_000);
  });
});

describe('tasks: stop replies in agentd\'s shapes', () => {
  it('a job waiting for review is not stopped (jobs.py cancel answers cancelled:false), so no 已停止', async () => {
    install();
    const d = deps();
    expect(pick(TASKS, T1).status).toBe('needs_review');
    await createTasksActions(d).stopNow([T1]);
    const said = d.push.mock.calls.map((c) => String(c[0]));
    expect(said.some((t) => t.includes('已停止'))).toBe(false);
    expect(said.join()).toContain('当前任务待复核，无法停止');
  });
});

describe('tasks: delivery decisions', () => {
  it('accept sends {expected_revision, generation, delivery_id} to /agent/tasks/{cid}/accept', async () => {
    const { calls } = install();
    const d = deps();
    const v2 = delivery(DLV_T1_V2);
    await createTasksActions(d).onTask(pick(TASKS, T1))({ kind: 'accept', deliveryId: DLV_T1_V2 });
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/agent/tasks/${T1}/accept`, body: { expected_revision: v2.revision, generation: v2.generation, delivery_id: DLV_T1_V2 } }]);
    expect(d.reload).toHaveBeenCalled();
    expect(d.push).toHaveBeenCalledWith(`已接受 v${v2.version}`);
  });

  it('reject takes no note; the note goes on as the job resume text', async () => {
    const { calls } = install();
    const v2 = delivery(DLV_T1_V2);
    await createTasksActions(deps()).onTask(pick(TASKS, T1))({ kind: 'reject', deliveryId: DLV_T1_V2, note: '按作者拆一列', useCurrentKernel: false });
    expect(writes(calls)).toEqual([
      { method: 'POST', path: `/agent/tasks/${T1}/reject`, body: { expected_revision: v2.revision, generation: v2.generation, delivery_id: DLV_T1_V2 } },
      { method: 'POST', path: `/agent/jobs/${hexOf(T1)}/resume`, body: { text: '按作者拆一列', use_current_backend: false } },
    ]);
  });

  it('a 409 shows the decision failure and reloads', async () => {
    install((_method, path) => (path.endsWith('/accept') ? { status: 409, body: { error: 'delivery_version_changed' }, error: { code: 'delivery_version_changed' } } : null));
    const d = deps();
    await createTasksActions(d).onTask(pick(TASKS, T1))({ kind: 'accept', deliveryId: DLV_T1_V2 });
    expect(d.setDecideFail).toHaveBeenLastCalledWith('delivery_version_changed', T1);
    expect(d.reload).toHaveBeenCalled();
  });

  it("a failed decision on one task is not shown on the next task picked from the list", async () => {
    pluginsOn('personal_agent');
    install((m, p) => (m === 'POST' && p.endsWith('/accept') ? { status: 409, body: { error: 'delivery_superseded' }, error: { code: 'delivery_superseded' } } : null));
    const client = createQueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const desk = renderHook(({ sel }) => useTaskDesk(null, null, () => sel, () => {}), { wrapper, initialProps: { sel: T1 as string } });
    await waitFor(() => expect(desk.result.current.view?.tasks.some((t) => t.id === T1)).toBe(true));
    await act(() => desk.result.current.actions!.onTask(pick(desk.result.current.view!.tasks, T1))({ kind: 'accept', deliveryId: DLV_T1_V2 }));
    expect(desk.result.current.decideFailFor(T1)).toBe('delivery_superseded');
    desk.rerender({ sel: T2 });
    expect(desk.result.current.decideFailFor(T2)).toBeNull();
  });

  it('a decision that fails after another task was picked shows its failure on the task it was sent for', async () => {
    pluginsOn('personal_agent');
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const B = 'job:2b8f1d0e3c4a5b6f9d7e8c1b0a2f3e42';
    const t1 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T1)!;
    const dlvB = { ...t1.delivery!, delivery_id: 'delivery-b0', canonical_task_id: B, run_id: 'run-b0', title: '整理下周计划' };
    const rowB = { ...t1, canonical_task_id: B, job_id: hexOf(B), title: '整理下周计划', run_id: 'run-b0', conversation_id: null, delivery: dlvB };
    let land: ((r: AgentdResponse<unknown>) => void) | null = null;
    const { bridge } = install((m, p) => {
      if (m === 'GET' && p.startsWith('/agent/tasks?')) return { status: 200, body: { tasks: [...WIRE_TASK_ROWS, rowB], next_cursor: null } };
      if (m === 'GET' && p.startsWith('/agent/deliveries?')) return { status: 200, body: { deliveries: [...WIRE_DELIVERIES, dlvB], next_cursor: null } };
      if (m === 'POST' && p === `/agent/tasks/${T1}/accept`) return new Promise((r) => (land = r)) as never;
      return null;
    });
    mountPage(bridge, `&sel=${encodeURIComponent(T1)}`);
    const bar = await screen.findByRole('group', { name: '任务操作' });
    fireEvent.click(await within(bar).findByRole('button', { name: /接受/ }));
    await waitFor(() => expect(land).not.toBeNull());
    fireEvent.click(document.querySelector(`[data-row="${B}"]`)!);
    await screen.findByRole('heading', { name: '整理下周计划' });
    await act(async () => land!({ status: 409, body: { error: 'delivery_already_decided' }, error: { code: 'delivery_already_decided' } }));
    expect(screen.queryByText('此版本已处理')).toBeNull();
    fireEvent.click(document.querySelector(`[data-row="${T1}"]`)!);
    expect(await screen.findByText('此版本已处理')).toBeTruthy();
  });
});

describe('tasks: opening an artifact', () => {
  it('a delivered file → POST /agent/deliveries/{id}/opened {artifact_id} on its newest delivery, then reload; another file posts nothing', async () => {
    const { bridge, calls } = install();
    vi.spyOn(bridge.open, 'artifact').mockResolvedValue(undefined as never);
    const d = deps();
    const art = delivery(DLV_T1_V2).artifacts[0]!;
    await createTasksActions(d).onTask(pick(TASKS, T1))({ kind: 'open_artifact', path: art.path });
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/agent/deliveries/${DLV_T1_V2}/opened`, body: { artifact_id: art.artifact_id } }]);
    expect(d.reload).toHaveBeenCalled();
    expect(d.setLocal).not.toHaveBeenCalled();
    calls.length = 0;
    await createTasksActions(deps()).onTask(pick(TASKS, T1))({ kind: 'open_artifact', path: '/Users/me/other.md' });
    expect(writes(calls)).toEqual([]);
  });
});

describe('tasks: continue, session message, approvals, questions, goals', () => {
  it('approval decision carries the card generation; a 409 says 已在别处更新 and reloads', async () => {
    const a2 = pick(APPROVALS, A2);
    const { calls } = install();
    await createTasksActions(deps()).approve([A2], 'allow');
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/approvals/${A2}/decision`, body: { generation: a2.generation, decision: 'allow' } }]);
    cleanup();
    vi.restoreAllMocks();
    install(() => ({ status: 409, body: { ok: false, error: 'generation_mismatch' }, error: { code: 'generation_mismatch' } }));
    const d = deps();
    await createTasksActions(d).approve([A2], 'deny');
    expect(d.push).toHaveBeenCalledWith('已在其他位置更新', { severity: 'danger' });
    expect(d.reload).toHaveBeenCalled();
  });

  it('a decided approval names its session by title, not by id', async () => {
    install();
    expect(pick(APPROVALS, A2).session_id).toBe(S_C07A);
    const d = deps();
    await createTasksActions(d).approve([A2], 'allow');
    expect(d.push).toHaveBeenCalledWith('已批准 │ companion');
  });

  it("an external session's approval row that is decided gives its place to the next row", async () => {
    install();
    const v = view();
    expect(v.tasks.find((t) => pendingOf(v, t.id).some((p) => p.id === A1))?.id).toBe(T5);
    const d = { ...deps(v), order: [T1, A1, T2] };
    await createTasksActions(d).approve([A1], 'allow');
    expect(d.select).toHaveBeenCalledWith(T2);
  });

  it('a coding review that is settled gives its place to the next row', async () => {
    install((m, p) => (m === 'POST' && p.endsWith('/accept') ? { status: 200, body: {} } : null));
    const code = { ...pick(TASKS, T1), task_id: 'code-1' };
    const d = { ...deps(), order: [T1, T2] };
    await createTasksActions(d).review(code, 'accept');
    expect(d.select).toHaveBeenCalledWith(T2);
  });

  it('answer sends {expected_version, answers}; dismiss sends {expected_version}', async () => {
    const q = pick(QUESTIONS, Q1);
    const { calls } = install();
    const a = createTasksActions(deps());
    await a.answer(q, { scope: ['单列一节'] });
    await a.cancelQuestion(q);
    expect(writes(calls)).toEqual([
      { method: 'POST', path: `/agent/interactions/${Q1}/answer`, body: { expected_version: q.revision, answers: { scope: ['单列一节'] } } },
      { method: 'POST', path: `/agent/interactions/${Q1}/dismiss`, body: { expected_version: q.revision } },
    ]);
  });
});

describe('tasks: create', () => {
  it('role with 不读资料 → POST /agent/jobs {title, text, scope_id: null, expected_outputs}', async () => {
    const { calls } = install();
    const draft: EditDraft = { ...newDraft('role'), title: '汇总纪要', brief: '合成一份', artifact: '会议/汇总.md', sections: '待办、负责人' };
    const r = await submitDraft(draft);
    expect(writes(calls)).toEqual([
      { method: 'POST', path: '/agent/jobs', body: { title: '汇总纪要', text: '合成一份', scope_id: null, expected_outputs: { artifacts: [{ path: '会议/汇总.md', checks: { required_sections: ['待办', '负责人'] } }] } } },
    ]);
    expect(r.select).toMatch(/^job:[a-f0-9]{32}$/);
  });

  it('code → POST /sessions {target, cwd: picked handle, prompt, mode}; a role task with a scope sends scope_id', async () => {
    const { calls } = install();
    const cwd = { handle: 'h-1', displayName: 'agent' };
    await submitDraft({ ...newDraft('code'), brief: '补测试', agent: 'codex', cwd, mode: 'workspace_write' });
    await submitDraft({ ...newDraft('role'), title: '汇总纪要', brief: '合成一份', scopeId: 'scope-1' });
    expect(writes(calls)).toEqual([
      { method: 'POST', path: '/sessions', body: { target: 'codex', cwd, prompt: '补测试', mode: 'workspace_write' } },
      { method: 'POST', path: '/agent/jobs', body: { title: '汇总纪要', text: '合成一份', scope_id: 'scope-1' } },
    ]);
  });

  it('a role task sent again keeps its Idempotency-Key until agentd answers; a changed one and the next after an answer get their own', async () => {
    const lost: AgentdResponse<unknown> = { status: 0, body: null, error: { code: 'offline', detail: 'connection reset by host' } };
    const refused: AgentdResponse<unknown> = { status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off', detail: 'plugin_off' } };
    let answer: AgentdResponse<unknown> | null = lost;
    const { bridge } = install((_, path) => (path === '/agent/jobs' ? answer : null));
    const draft: EditDraft = { ...newDraft('role'), title: '汇总纪要', brief: '合成一份' };
    const send = async (d: EditDraft) => {
      await submitDraft(d).catch(() => {});
      return vi.mocked(bridge.agentd.request).mock.calls.at(-1)![3]?.['Idempotency-Key'];
    };
    const first = await send(draft);
    expect(first).toBeTruthy();
    const changed = await send({ ...draft, brief: '合成两份' });
    expect(changed).toBeTruthy();
    expect(changed).not.toBe(first);
    answer = null;
    expect(await send({ ...draft })).toBe(first);
    answer = refused;
    const next = await send(draft);
    expect(next).not.toBe(first);
    // agentd replays a refusal under its key.
    answer = null;
    expect(await send(draft)).not.toBe(next);
  });

  it('a role task sent again long after a lost answer is a new task', async () => {
    let answer: AgentdResponse<unknown> | null = { status: 0, body: null, error: { code: 'timeout', detail: 'agentd did not answer in time' } };
    const { bridge } = install((_, path) => (path === '/agent/jobs' ? answer : null));
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    const start = Date.now();
    const send = async (at: number) => {
      now.mockReturnValue(start + at);
      await submitDraft({ ...newDraft('role'), title: '今天的周报', brief: '写今天的周报' }).catch(() => {});
      return vi.mocked(bridge.agentd.request).mock.calls.at(-1)![3]?.['Idempotency-Key'];
    };
    const first = await send(0);
    expect(await send(9 * 60_000)).toBe(first);
    answer = null;
    expect(await send(20 * 60_000)).not.toBe(first);
  });

  it('a code task needs a picked folder; an artifact must be a relative md/txt/csv/json path', () => {
    expect(draftProblem({ ...newDraft('code'), cwd: null }, true)).toBe('请先选择工作目录');
    expect(draftProblem({ ...newDraft('code'), cwd: null }, false)).toBe('当前客户端环境不支持原生目录选择');
    expect(draftProblem({ ...newDraft('role'), title: '测试', brief: '测试要求', artifact: '/abs/a.md' }, true)).toContain('相对路径');
    expect(draftProblem({ ...newDraft('role'), title: '测试', brief: '测试要求', artifact: 'a.docx' }, true)).toContain('相对路径');
  });

  it("refuses the artifact paths workspace.py _relative refuses: a backslash, an empty or '.' part", () => {
    const problem = (artifact: string) => draftProblem({ ...newDraft('role'), title: '测试', brief: '测试要求', artifact }, true);
    for (const p of ['notes\\report.md', 'notes//report.md', './report.md', 'notes/./report.md', 'a/../b.md']) expect(problem(p), p).toContain('相对路径');
    for (const p of ['report.md', 'notes/report.md', 'notes/.report.md', '..a.md']) expect(problem(p), p).toBeNull();
  });
});

describe('tasks: reads', () => {
  it('extras: a tool call still open when its run ended shows as failed, not running', async () => {
    const real = createFakeBridge({ surface: 'main', still: true });
    const listed = (await real.agentd.request('GET', '/agent/runs/run-0f11/items', undefined)) as AgentdResponse<{ items: Record<string, unknown>[] }>;
    const open = { ...listed.body!.items[0]!, status: 'started' };
    install((method, path) => (method === 'GET' && path === '/agent/runs/run-0f11/items' ? { status: 200, body: { items: [open] } } as never : null));
    const x = await loadTaskExtras(pick(TASKS, T6), false);
    expect(x.tools.map((t) => t.status)).toEqual(['failed']);
  });

  it('extras: a run that had ended at the last read lends its items to the next read instead of being read again', async () => {
    const { calls } = install();
    const items = () => calls.filter((c) => c.path === '/agent/runs/run-0f11/items').length;
    let x = await loadTaskExtras(pick(TASKS, T6), false);
    x = await loadTaskExtras(pick(TASKS, T6), false, 1, x);
    const tools = x.tools;
    x = await loadTaskExtras(pick(TASKS, T6), false, 1, x);
    x = await loadTaskExtras(pick(TASKS, T6), false, 1, x);
    expect(items()).toBe(2);
    expect(x.tools).toEqual(tools);
  });

  it('extras: an ended run whose items were taken back shows them blank on the next read', async () => {
    let taken = false;
    const { bridge } = install();
    const prior = vi.mocked(bridge.agentd.request).getMockImplementation()!;
    // store.redact_items blanks the run's items and marks the run delivery_revoked in one step.
    vi.mocked(bridge.agentd.request).mockImplementation(async (m, p, b) => {
      const res = (await prior(m, p, b)) as AgentdResponse<{ items?: Array<Record<string, unknown>>; runs?: Array<Record<string, unknown>> }>;
      if (!taken || !res.body) return res as never;
      if (res.body.items) return { ...res, body: { items: res.body.items.map((i) => ({ ...i, text: '', summary: null, steps: null })) } } as never;
      if (res.body.runs) return { ...res, body: { runs: res.body.runs.map((r) => ({ ...r, delivery_revoked: 1 })) } } as never;
      return res as never;
    });
    let x = await loadTaskExtras(pick(TASKS, T6), false);
    x = await loadTaskExtras(pick(TASKS, T6), false, 1, x);
    expect(x.plan).not.toBeNull();
    taken = true;
    x = await loadTaskExtras(pick(TASKS, T6), false, 1, x);
    expect(x.plan).toBeNull();
    expect(x.tools.every((t) => t.summary == null)).toBe(true);
  });

  it('an external task reads nothing', async () => {
    const { calls } = install();
    const x = await loadTaskExtras(pick(TASKS, T5), false);
    expect(calls).toEqual([]);
    expect(x.steps).toEqual([]);
  });
});

describe('tasks: what the page shows', () => {
  it('a revoked delivery shows one placeholder line instead of the files', () => {
    render(<Artifacts delivery={{ ...delivery(DLV_T1_V2), redacted: true, artifacts: [] }} canReveal={false} nativeOff={{}} onOpen={noop} onReveal={noop} onCopy={noop} onRevert={noop} />);
    expect(document.body.textContent).toContain('该版本已撤回');
    expect(screen.queryByRole('group', { name: '产物' })).toBeNull();
  });
});

describe('tasks: failure reasons and native entries', () => {
  it('a message while the session runs a turn (409 busy) says to wait, not 已在别处更新, and does not reload', async () => {
    install((_method, path) => (path.endsWith('/messages') ? { status: 409, body: { error: 'busy' }, error: { code: 'busy' } } : null));
    const d = deps();
    await createTasksActions(d).onTask(pick(TASKS, T2))({ kind: 'send_session', text: '先跑测试' });
    expect(d.push).toHaveBeenCalledWith('会话正在执行当前轮次，请等待结束后发送', { severity: 'danger' });
    expect(d.reload).not.toHaveBeenCalled();
  });

  it('a review another client already settled (409 invalid_state) reads the task again and names no stop', async () => {
    install((_method, path) => (path.endsWith('/accept') ? { status: 409, body: { error: 'invalid_state' }, error: { code: 'invalid_state' } } : null));
    const d = deps();
    await createTasksActions(d).review({ ...pick(TASKS, T1), task_id: 'code-1' }, 'accept');
    expect(d.reload).toHaveBeenCalledTimes(1);
    expect(String(d.push.mock.calls[0]?.[0])).toBe('任务当前状态不支持此操作');
  });

  it('a refusal with a code the page has no words for shows no code and offers to copy the diagnostics', async () => {
    const { bridge } = install((_method, path) => (path.endsWith('/messages') ? { status: 400, body: { error: 'odd_fault' }, error: { code: 'odd_fault' } } : null));
    const appAction = vi.spyOn(bridge.app, 'action').mockResolvedValue(undefined as never);
    const write = vi.spyOn(bridge.clipboard, 'writeText');
    const d = deps();
    await createTasksActions(d).onTask(pick(TASKS, T2))({ kind: 'send_session', text: '先跑测试' });
    const [text, opts] = d.push.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
    expect(text).not.toContain('odd_fault');
    expect(opts.action.label).toBe('复制诊断信息');
    opts.action.onClick();
    await waitFor(() => expect(d.push).toHaveBeenLastCalledWith('已复制诊断信息'));
    expect(appAction).toHaveBeenCalledWith('copy_diagnostics');
    expect(write).not.toHaveBeenCalled();
  });

  it('a failure with no words at all says the cause is unknown and offers to copy the diagnostics', async () => {
    const { bridge } = install();
    vi.spyOn(bridge.open, 'jumpToSession').mockRejectedValue({});
    const d = deps();
    await createTasksActions(d).jumpTo(view().sessions[1]!).catch(() => {});
    await waitFor(() => expect(d.push).toHaveBeenCalled());
    const [text, opts] = d.push.mock.calls[0] as [string, { action?: { label: string } }];
    expect(text).toBe('操作未完成，原因未知。可稍后重试，或复制诊断信息反馈');
    expect(opts.action?.label).toBe('复制诊断信息');
  });

  it('op_not_allowed on open or copy marks the entry off once', async () => {
    const { bridge } = install();
    vi.spyOn(bridge.open, 'artifact').mockRejectedValue({ code: 'op_not_allowed' });
    vi.spyOn(bridge.clipboard, 'writeText').mockRejectedValue({ code: 'not_implemented' });
    const d = { ...deps(), nativeOff: vi.fn() };
    const on = createTasksActions(d).onTask(pick(TASKS, T1));
    await on({ kind: 'open_artifact', path: '/a.md' });
    await on({ kind: 'copy_path', path: '/a.md' });
    expect(d.nativeOff.mock.calls).toEqual([['artifact'], ['copy']]);
  });

  it('entries marked off: a file opens nothing and says why; 打开 and 复制路径 are disabled with the reason', () => {
    const arts = delivery(DLV_T1_V2).artifacts;
    const onOpen = vi.fn();
    files(arts, { onOpen, nativeOff: { artifact: NATIVE_OFF.artifact, copy: NATIVE_OFF.copy } });
    const tile = within(screen.getByRole('group', { name: '产物' })).getByRole('button', { name: new RegExp(arts[0]!.name) });
    fireEvent.click(tile);
    expect(onOpen).not.toHaveBeenCalled();
    expect(tile.getAttribute('title')).toContain(NATIVE_OFF.artifact);
    fireEvent.contextMenu(tile);
    for (const [name, why] of [['打开', NATIVE_OFF.artifact], ['复制路径', NATIVE_OFF.copy]] as const) {
      // The shared menu writes the reason after the label.
      const it = screen.getByRole('menuitem', { name: `${name}${why}` });
      expect(it.getAttribute('aria-disabled')).toBe('true');
      expect(it.getAttribute('title')).toBe(why);
    }
  });
});

describe('tasks: feed reads only what changed', () => {
  it('a burst while a read is in flight runs one more read after it, not one per event', async () => {
    vi.useFakeTimers();
    try {
      let emit: (e: StreamEvent) => void = () => {};
      const { bridge } = install();
      vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
        emit = on;
        return () => {};
      });
      let finish: () => void = () => {};
      const onChange = vi.fn(() => new Promise<void>((r) => (finish = r)));
      renderHook(() => useTasksFeed(onChange, () => true));
      emit({ event: 'delivery', id: '1', data: '{}' });
      await vi.advanceTimersByTimeAsync(300);
      expect(onChange).toHaveBeenCalledTimes(1);
      emit({ event: 'delivery', id: '2', data: '{}' });
      await vi.advanceTimersByTimeAsync(300);
      emit({ event: 'delivery', id: '3', data: '{}' });
      await vi.advanceTimersByTimeAsync(300);
      expect(onChange).toHaveBeenCalledTimes(1);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(onChange).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a row event is read within a second while the selected run streams its reply', async () => {
    vi.useFakeTimers();
    try {
      let emit: (e: StreamEvent) => void = () => {};
      const { bridge } = install();
      vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
        emit = on;
        return () => {};
      });
      const onChange = vi.fn(() => Promise.resolve());
      renderHook(() => useTasksFeed(onChange, () => true));
      emit({ event: 'approval', id: 'a', data: '{}' });
      for (let i = 0; i < 10; i += 1) {
        emit({ event: 'agent_item', id: `i${i}`, data: JSON.stringify({ run_id: 'run-1', kind: 'assistant_text' }) });
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(onChange).toHaveBeenCalledWith('base');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a feed reset forgets the live plans, so the steps come from the read again', async () => {
    let emit: (e: StreamEvent) => void = () => {};
    let reset: () => void = () => {};
    const { bridge } = install();
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on, gone) => {
      emit = on;
      reset = gone;
      return () => {};
    });
    const { result } = renderHook(() => useTasksFeed(() => Promise.resolve(), () => false));
    act(() => emit({ event: 'plan', id: 'p', data: JSON.stringify({ run_id: 'run-1', revision: 2, steps: [{ text: '读资料', status: 'in_progress' }] }) }));
    expect(Object.keys(result.current.plans)).toEqual(['run-1']);
    act(() => reset());
    expect(result.current.plans).toEqual({});
  });

  it("a run's end drops its live plan once the row read after it lands", async () => {
    vi.useFakeTimers();
    try {
      let emit: (e: StreamEvent) => void = () => {};
      const { bridge } = install();
      vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
        emit = on;
        return () => {};
      });
      const { result } = renderHook(() => useTasksFeed(() => Promise.resolve(), () => false));
      const plan = (run: string) => ({ event: 'plan', id: run, data: JSON.stringify({ run_id: run, revision: 1, steps: [{ text: '读资料', status: 'in_progress' }] }) });
      act(() => emit(plan('run-1')));
      act(() => emit(plan('run-2')));
      act(() => emit({ event: 'agent_run', id: 'e', data: JSON.stringify({ run_id: 'run-1', phase: 'completed' }) }));
      expect(Object.keys(result.current.plans)).toEqual(['run-1', 'run-2']);
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(Object.keys(result.current.plans)).toEqual(['run-2']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an ended run is forgotten: its end names it to onPlansGone, and a later event of it counts as new', () => {
    let emit: (e: StreamEvent) => void = () => {};
    const { bridge } = install();
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
      emit = on;
      return () => {};
    });
    const changes: string[] = [];
    const gone = vi.fn();
    const stop = watchTasksFeed(() => {}, (what) => changes.push(what), () => false, () => {}, gone);
    const phase = (p: string) => emit({ event: 'agent_run', id: p, data: JSON.stringify({ run_id: 'run-1', phase: p }) });
    phase('running');
    phase('completed');
    expect(gone).toHaveBeenCalledWith('run-1');
    phase('completed');
    expect(changes).toEqual(['base', 'base', 'base']);
    stop();
  });

  it('opened without sel, an item of the run of the task selected by default reads its steps again', async () => {
    pluginsOn('personal_agent');
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const ons: ((e: StreamEvent) => void)[] = [];
    const { bridge, calls } = install();
    mountPage(bridge, '', (on) => ons.push(on));
    const row = await waitFor(() => {
      const r = document.querySelector('[data-row][aria-pressed="true"]')?.getAttribute('data-row');
      expect(r).toBeTruthy();
      return r!;
    });
    const steps = () => calls.filter((c) => c.path.startsWith(`/agent/tasks/${seg(row)}/steps`)).length;
    await waitFor(() => expect(steps()).toBe(1));
    const run = await waitFor(() => {
      const r = calls.find((c) => /^\/agent\/runs\/[^/?]+\/items$/.test(c.path))?.path.split('/')[3];
      expect(r).toBeTruthy();
      return decodeURIComponent(r!);
    });
    act(() => ons.forEach((on) => on({ event: 'agent_item', id: 'i1', data: JSON.stringify({ run_id: run, kind: 'assistant_text' }) })));
    await waitFor(() => expect(steps()).toBe(2), { timeout: 2000 });
  });
});

describe('tasks: the list past its first page', () => {
  beforeEach(() => pluginsOn('personal_agent'));
  const OLD = `job:${'f'.repeat(32)}`;
  /** `/agent/tasks` as two pages: the fixture rows, the first titled `s.title`, then one older task; `s.hold` keeps the second page back while set. */
  function twoPages() {
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const old = { ...t6, canonical_task_id: OLD, job_id: 'f'.repeat(32), run_id: null, run_count: 0, title: '旧任务 150' };
    const s = { title: '周报', hold: null as Promise<void> | null };
    const { calls } = install((m, p) => {
      if (m !== 'GET' || !p.startsWith('/agent/tasks?')) return null;
      if (!p.includes('cursor=')) return { status: 200, body: { tasks: WIRE_TASK_ROWS.map((r, i) => (i === 0 ? { ...r, title: s.title } : r)), next_cursor: 'c2' } };
      const page = { status: 200, body: { tasks: [old], next_cursor: null } };
      return (s.hold ? s.hold.then(() => page) : page) as never;
    });
    const client = createQueryClient();
    const { result } = renderHook(() => useTasksList(false, true, null), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    const titles = () => result.current.data?.tasks.map((t) => t.title) ?? [];
    return { s, calls, client, result, titles };
  }
  const gate = () => {
    let open: () => void = () => {};
    return { promise: new Promise<void>((r) => (open = r)), open: () => open() };
  };

  it('reading the first page again keeps the later pages in the list while they are read again', async () => {
    const { s, client, result, titles } = twoPages();
    await waitFor(() => expect(titles()).toContain('旧任务 150'));
    const g = gate();
    s.hold = g.promise;
    s.title = '周报（新）';
    await act(() => client.refetchQueries({ queryKey: result.current.key, exact: true }));
    void client.refetchQueries({ queryKey: [...result.current.key, 'rest'], exact: true });
    await waitFor(() => expect(titles()).toContain('周报（新）'));
    expect(titles()).toContain('旧任务 150');
    await act(async () => g.open());
  });

  it('later pages read from the old first page do not bring back what the new first page changed', async () => {
    const { s, calls, client, titles } = twoPages();
    await waitFor(() => expect(titles()).toContain('旧任务 150'));
    const g = gate();
    s.hold = g.promise;
    s.title = '周报（新）';
    act(() => void client.invalidateQueries({ queryKey: ['tasks-page'] }));
    await waitFor(() => expect(calls.filter((c) => c.path === '/agent/tasks?limit=100')).toHaveLength(2));
    await act(async () => g.open());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(titles()).toContain('周报（新）');
    expect(titles()).toContain('旧任务 150');
  });

  /** Lists DLV_T1_V2's task in the first page and one older task in the second, reads both again with `readAgain` after renaming the first, then sends a receipt for DLV_T1_V2. */
  async function receiptAfter(readAgain: (desk: { reload: () => Promise<unknown> }, client: ReturnType<typeof createQueryClient>) => Promise<unknown>) {
    const wire = WIRE_DELIVERIES.find((x) => x.delivery_id === DLV_T1_V2)!;
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const old = { ...t6, canonical_task_id: OLD, job_id: 'f'.repeat(32), run_id: null, run_count: 0, title: '旧任务 150' };
    let title = '周报';
    const rows = () => WIRE_TASK_ROWS.map((t) => (t.delivery?.delivery_id === DLV_T1_V2 ? { ...t, title, delivery: { ...t.delivery, viewed_at: null } } : t));
    install((m, p) => {
      if (m === 'POST' && p.endsWith('/viewed')) return { status: 200, body: { delivery: { ...wire, revision: wire.revision + 1, viewed_at: atS(14, 32) } } };
      if (m !== 'GET' || !p.startsWith('/agent/tasks?')) return null;
      return { status: 200, body: p.includes('cursor=') ? { tasks: [old], next_cursor: null } : { tasks: rows(), next_cursor: 'c2' } };
    });
    const client = createQueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const desk = renderHook(() => useTaskDesk(null, null, () => null, () => {}), { wrapper });
    const titles = () => desk.result.current.view?.tasks.map((t) => t.title) ?? [];
    await waitFor(() => expect(titles()).toContain('旧任务 150'));
    title = '周报（新）';
    await act(() => readAgain(desk.result.current, client));
    await waitFor(() => expect(titles()).toContain('周报（新）'));
    act(() => desk.result.current.receipt(DLV_T1_V2, 'viewed'));
    await waitFor(() => expect(desk.result.current.view?.deliveries.find((d) => d.id === DLV_T1_V2)?.revision).toBe(wire.revision + 1));
  }

  it('a receipt after both pages were read again keeps the revision it returned', () => receiptAfter((desk) => desk.reload()));

  // SessionMenu invalidates every ['tasks-page'] entry after a rename, so the first page and the rest are read at once.
  it('a receipt after all task list reads were invalidated keeps the revision it returned', () =>
    receiptAfter((_, client) => client.invalidateQueries({ queryKey: ['tasks-page'] })));

  it('feed events read the pages past the first at most once per REST_GAP_MS, and what they held back at its end', async () => {
    vi.useFakeTimers();
    try {
      const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
      const old = { ...t6, canonical_task_id: OLD, job_id: 'f'.repeat(32), run_id: null, run_count: 0, title: '旧任务 150' };
      const { bridge, calls } = install((m, p) =>
        m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: p.includes('cursor=') ? { tasks: [old], next_cursor: null } : { tasks: WIRE_TASK_ROWS, next_cursor: 'c2' } } : null,
      );
      let emit: (e: StreamEvent) => void = () => {};
      vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
        emit = on;
        return () => {};
      });
      const client = createQueryClient();
      renderHook(() => useTaskDesk(null, null, () => null, () => {}), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
      const read = (later: boolean) => calls.filter((c) => c.path.startsWith('/agent/tasks?') && c.path.includes('cursor=') === later).length;
      await act(() => vi.advanceTimersByTimeAsync(100));
      expect([read(false), read(true)]).toEqual([1, 1]);
      for (const id of ['1', '2', '3']) {
        act(() => emit({ event: 'delivery', id, data: '{}' }));
        await act(() => vi.advanceTimersByTimeAsync(2000));
      }
      expect([read(false), read(true)]).toEqual([4, 1]);
      await act(() => vi.advanceTimersByTimeAsync(REST_GAP_MS));
      expect(read(true)).toBe(2);
      client.clear();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a row a new task pushes from the first page to the second stays listed after the feed read', async () => {
    vi.useFakeTimers();
    try {
      const last = WIRE_TASK_ROWS.at(-1)!;
      const row = (id: string, title: string) => ({ ...last, canonical_task_id: id, job_id: id.slice(4), run_id: null, run_count: 0, title });
      const old = row(OLD, '旧任务 150');
      const fresh = row(`job:${'e'.repeat(32)}`, '新任务');
      let added = false;
      const { bridge } = install((m, p) => {
        if (m !== 'GET' || !p.startsWith('/agent/tasks?')) return null;
        const later = p.includes('cursor=');
        const body = !added
          ? later ? { tasks: [old], next_cursor: null } : { tasks: WIRE_TASK_ROWS, next_cursor: 'c2' }
          : later ? { tasks: [last, old], next_cursor: null } : { tasks: [fresh, ...WIRE_TASK_ROWS.slice(0, -1)], next_cursor: 'c3' };
        return { status: 200, body };
      });
      let emit: (e: StreamEvent) => void = () => {};
      vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
        emit = on;
        return () => {};
      });
      const client = createQueryClient();
      const { result } = renderHook(() => useTaskDesk(null, null, () => null, () => {}), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
      const ids = () => result.current.list.data?.wire.rows.map((r) => r.canonical_task_id) ?? [];
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(ids()).toContain(last.canonical_task_id);
      added = true;
      act(() => emit({ event: 'task', id: '1', data: '{}' }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(ids()).toContain(fresh.canonical_task_id);
      expect(ids()).toContain(last.canonical_task_id);
      client.clear();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a later page that fails says the list is incomplete and offers to read it again', async () => {
    const { bridge } = install((m, p) =>
      m === 'GET' && p.startsWith('/agent/tasks?')
        ? p.includes('cursor=')
          ? { status: 500, body: { error: 'internal' }, error: { code: 'internal' } }
          : { status: 200, body: { tasks: WIRE_TASK_ROWS, next_cursor: 'c2' } }
        : null,
    );
    mountPage(bridge, '');
    const alert = (await screen.findByText('任务列表未能完整读取，部分任务未显示')).closest('[role="alert"]') as HTMLElement;
    expect(within(alert).getByRole('button', { name: '重试' })).toBeTruthy();
  });
});

describe('tasks: a task in 进行中 that fails while another is shown says so', () => {
  beforeEach(() => {
    pluginsOn('personal_agent');
    void vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  const NOTICE = '「汇总 10 月开销表」失败了';
  const doneTab = () => screen.getByRole('tab', { name: '历史记录' });

  /** The page with T3 (汇总 10 月开销表) in `first` state; the returned call fails it and tells the feed. */
  async function mountFailing(search: string, first: string) {
    let state = first;
    const { bridge } = install((m, p) =>
      m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: { tasks: WIRE_TASK_ROWS.map((r) => (r.canonical_task_id === T3 ? { ...r, state } : r)), next_cursor: null } } : null,
    );
    let emit: (e: StreamEvent) => void = () => {};
    mountPage(bridge, search, (on) => (emit = on));
    await waitFor(() => expect(document.querySelector(`[data-row="${T2}"], [data-row="${T3}"]`)).not.toBeNull());
    return () => {
      state = 'failed';
      act(() => emit({ event: 'task', id: '1', data: '{}' }));
    };
  }

  it('an unselected running task that fails shows a notice; 查看 opens it under 历史记录', async () => {
    const fail = await mountFailing(`&tab=run&sel=${T2}`, 'running');
    expect(document.querySelector(`[data-row="${T3}"]`)).not.toBeNull();
    fail();
    const notice = await screen.findByText(NOTICE);
    fireEvent.click(within(notice.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: '查看' }));
    await waitFor(() => expect(doneTab().getAttribute('aria-selected')).toBe('true'));
    expect(await screen.findByRole('heading', { name: '汇总 10 月开销表' })).toBeTruthy();
    expect(document.querySelector(`[data-row="${T3}"]`)?.getAttribute('aria-pressed')).toBe('true');
  });

  it('the selected task that fails moves to 历史记录 without a notice', async () => {
    const fail = await mountFailing(`&tab=run&sel=${T3}`, 'running');
    fail();
    await waitFor(() => expect(doneTab().getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('a task shown only by default that fails leaves 进行中 with a notice', async () => {
    const fail = await mountFailing('&tab=run', 'waiting_user');
    await waitFor(() => expect(document.querySelector(`[data-row="${T3}"]`)?.getAttribute('aria-pressed')).toBe('true'));
    fail();
    const notice = await screen.findByText(NOTICE);
    fireEvent.click(within(notice.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: '查看' }));
    await waitFor(() => expect(doneTab().getAttribute('aria-selected')).toBe('true'));
    expect(document.querySelector(`[data-row="${T3}"]`)?.getAttribute('aria-pressed')).toBe('true');
    // The toast queue outlives the page: let the closed notice leave before the next case looks for none.
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
  });

  it('a task already failed when the page opens shows no notice', async () => {
    await mountFailing(`&tab=run&sel=${T2}`, 'failed');
    await waitFor(() => expect(document.querySelector(`[data-row="${T2}"]`)).not.toBeNull());
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it('a task created after the page opened and failed before its first read shows a notice', async () => {
    const t3 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T3)!;
    let rows = WIRE_TASK_ROWS.filter((r) => r !== t3);
    const { bridge } = install((m, p) => (m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: { tasks: rows, next_cursor: null } } : null));
    let emit: (e: StreamEvent) => void = () => {};
    mountPage(bridge, `&tab=run&sel=${T2}`, (on) => (emit = on));
    await waitFor(() => expect(document.querySelector(`[data-row="${T2}"]`)).not.toBeNull());
    rows = [...rows, { ...t3, state: 'failed', created_at: NOW / 1000 }];
    act(() => emit({ event: 'task', id: '1', data: '{}' }));
    const notice = await screen.findByText(NOTICE);
    fireEvent.click(within(notice.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: '查看' }));
    await waitFor(() => expect(document.querySelector(`[data-row="${T3}"]`)?.getAttribute('aria-pressed')).toBe('true'));
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
  });

  it('a failed task first read from a later page shows no notice', async () => {
    const t3 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T3)!;
    const { bridge } = install((m, p) =>
      m === 'GET' && p.startsWith('/agent/tasks?')
        ? { status: 200, body: p.includes('cursor=') ? { tasks: [{ ...t3, state: 'failed' }], next_cursor: null } : { tasks: WIRE_TASK_ROWS.filter((r) => r !== t3), next_cursor: 'c2' } }
        : null,
    );
    mountPage(bridge, '&tab=done');
    await waitFor(() => expect(document.querySelector(`[data-row="${T3}"]`)).not.toBeNull());
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

describe('tasks: own coding session rename, archive, delete (⋯)', () => {
  const mountSelected = (task: typeof T2 | typeof T5 = T2) => mountDetail(task);
  const item = async (name: string | RegExp) => {
    fireEvent.click(await screen.findByRole('button', { name: '会话操作' }));
    const it = await screen.findByRole('menuitem', { name });
    expect(it.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(it);
  };

  it('delete asks first; confirming DELETEs with {expected_version}; cancelling sends nothing', async () => {
    const { calls } = install();
    mountSelected();
    await item('删除');
    let dlg = screen.getByRole('dialog', { name: /删除会话「修 HostLink 断线重连」/ });
    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }));
    expect(writes(calls)).toEqual([]);
    await item('删除');
    dlg = screen.getByRole('dialog', { name: /删除会话/ });
    fireEvent.click(within(dlg).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(writes(calls)).toEqual([{ method: 'DELETE', path: `/sessions/${S_C07A}`, body: { expected_version: 1 } }]));
    expect(await screen.findByText('已删除会话')).toBeTruthy();
  });

  it('a 409 version_conflict says 已在别处更新 and reads /sessions again; 409 busy says to stop first', async () => {
    let code = 'version_conflict';
    const { calls } = install((method, path) => (method !== 'GET' && path.startsWith('/sessions/own:') ? { status: 409, body: { error: code }, error: { code } } : null));
    mountSelected();
    await item('归档');
    expect(await screen.findByText('已在其他位置更新')).toBeTruthy();
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/sessions')).toHaveLength(2));
    code = 'busy';
    await item('删除');
    fireEvent.click(within(screen.getByRole('dialog', { name: /删除会话/ })).getByRole('button', { name: '删除' }));
    expect(await screen.findByText('会话正在执行当前轮次，请先停止后再归档或删除')).toBeTruthy();
  });
});

describe('tasks: 立即运行 on a schedule', () => {
  // Under a bridge the page clock is the wall clock; the fixture scope is in force at NOW.
  beforeEach(() => {
    pluginsOn('personal_agent');
    void vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  it('a schedule whose last run failed but whose scope is in force can run now; a scope gone now blocks it', async () => {
    const { bridge } = install((m, p) => (m === 'GET' && p === '/schedules' ? listed() : null));
    mountPage(bridge, `&tab=sched&sel=${SCHED.schedule_id}`);
    await waitFor(async () => expect(off(await runBtn())).toBe(false));
    cleanup();
    const gone = install((m, p) => (m === 'GET' && p === '/schedules' ? listed({ ...SCHED, scope_id: 'f'.repeat(32) }) : null));
    mountPage(gone.bridge, `&tab=sched&sel=${SCHED.schedule_id}`);
    await screen.findByText('原授权当前不可用');
    expect(off(await runBtn())).toBe(true);
  });

  it('two clicks before agentd answers send one run', async () => {
    let answer: (r: unknown) => void = () => {};
    const { bridge, calls } = install((m, p) =>
      m === 'GET' && p === '/schedules' ? listed() : m === 'POST' && p.endsWith('/run') ? (new Promise((r) => (answer = r)) as never) : null,
    );
    mountPage(bridge, `&tab=sched&sel=${SCHED.schedule_id}`);
    await waitFor(async () => expect(off(await runBtn())).toBe(false));
    const btn = await runBtn();
    fireEvent.click(btn);
    fireEvent.click(btn);
    await act(async () => answer({ status: 202, body: { schedule_id: SCHED.schedule_id, job_id: 'j' } }));
    expect(writes(calls).filter((c) => c.path.endsWith('/run'))).toHaveLength(1);
  });
});

describe('tasks: 看那次任务 opens that job where it is', () => {
  beforeEach(() => {
    pluginsOn('personal_agent');
    void vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  it('a selection that is not among the rows says so instead of showing the first row', async () => {
    const { bridge } = install();
    mountPage(bridge, `&tab=done&sel=${T3}`);
    expect(await screen.findByText('未在当前列表中找到该项')).toBeTruthy();
    expect(document.querySelector('[data-row][aria-pressed="true"]')).toBeNull();
  });

  it('a task selected in 进行中 that has ended, as one just stopped, shows its detail under 已完成', async () => {
    const { bridge } = install();
    mountPage(bridge, `&tab=run&sel=${T6}`);
    expect(await screen.findByRole('heading', { name: '下载资源索引' })).toBeTruthy();
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
  });

  it('a selected finished task past the first page of 已完成 shows its detail', async () => {
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const old = Array.from({ length: 25 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(32, '0');
      return { ...t6, canonical_task_id: `job:${hex}`, job_id: hex, run_id: null, run_count: 0, title: `旧任务 ${i + 1}`, created_at: t6.created_at - 3600 * (i + 1), updated_at: t6.updated_at - 3600 * (i + 1) };
    });
    const { bridge } = install((m, p) => (m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: { tasks: [...WIRE_TASK_ROWS, ...old], next_cursor: null } } : null));
    mountPage(bridge, `&tab=done&sel=${old[24]!.canonical_task_id}`);
    expect(await screen.findByRole('heading', { name: '旧任务 25' })).toBeTruthy();
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
  });

  it('a search with more hits than the page shows offers 加载更多, which lists the rest', async () => {
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const old = Array.from({ length: 25 }, (_, i) => {
      const hex = (i + 1).toString(16).padStart(32, '0');
      return { ...t6, canonical_task_id: `job:${hex}`, job_id: hex, run_id: null, run_count: 0, title: `旧任务 ${i + 1}`, created_at: t6.created_at - 3600 * (i + 1), updated_at: t6.updated_at - 3600 * (i + 1) };
    });
    const { bridge } = install((m, p) => (m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: { tasks: [...WIRE_TASK_ROWS, ...old], next_cursor: null } } : null));
    mountPage(bridge, '&tab=done');
    const list = await screen.findByRole('region', { name: '任务列表' });
    await within(list).findByText('旧任务 1');
    fireEvent.change(screen.getByLabelText('搜索历史任务'), { target: { value: '旧任务' } });
    await waitFor(() => expect(within(list).queryByText('旧任务 21')).toBeNull());
    fireEvent.click(within(list).getByRole('button', { name: /加载更多/ }));
    expect(await within(list).findByText('旧任务 25')).toBeTruthy();
  });
});

describe('tasks: a pending read that half failed', () => {
  beforeEach(() => {
    pluginsOn('personal_agent');
    void vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  it('says so on 进行中 instead of listing no approvals', async () => {
    const { bridge } = install((m, p) => (m === 'GET' && p === '/approvals' ? { status: 503, body: null, error: { code: 'unavailable' } } : null));
    mountPage(bridge, '');
    expect(await screen.findByText('待处理任务未能完整读取')).toBeTruthy();
  });
});

describe('tasks: a receipt reply against a newer delivery', () => {
  it('does not put an older, unredacted revision over a redacted newer one', async () => {
    pluginsOn('personal_agent');
    const wire = WIRE_DELIVERIES.find((x) => x.delivery_id === DLV_T1_V2)!;
    let answer: (r: unknown) => void = () => {};
    const rows = WIRE_TASK_ROWS.map((t) => (t.delivery?.delivery_id === DLV_T1_V2 ? { ...t, delivery: { ...t.delivery, viewed_at: null } } : t));
    const { calls } = install((m, p) =>
      m === 'POST' && p.endsWith('/viewed') ? (new Promise((r) => (answer = r)) as never) : m === 'GET' && p.startsWith('/agent/tasks?') ? { status: 200, body: { tasks: rows, next_cursor: null } } : null,
    );
    const client = createQueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const desk = renderHook(() => useTaskDesk(null, null, () => null, () => {}), { wrapper });
    await waitFor(() => expect(desk.result.current.view?.deliveries.find((d) => d.id === DLV_T1_V2)?.viewed_at).toBeNull());
    act(() => desk.result.current.receipt(DLV_T1_V2, 'viewed'));
    await waitFor(() => expect(writes(calls).map((c) => c.path)).toEqual([`/agent/deliveries/${DLV_T1_V2}/viewed`]));
    const r = wire.revision;
    const redact = (b: TasksListPage | undefined) => b && { ...b, deliveries: b.deliveries.map((x) => (x.id === DLV_T1_V2 ? { ...x, revision: r + 2, redacted: true, artifacts: [] } : x)) };
    act(() => void client.setQueriesData<TasksListPage>({ queryKey: ['tasks-page'] }, redact));
    await act(async () => answer({ status: 200, body: { delivery: { ...wire, revision: r + 1, viewed_at: atS(14, 32) } } }));
    const cached = client.getQueriesData<TasksListPage>({ queryKey: ['tasks-page'] }).flatMap(([, b]) => b?.deliveries ?? []).filter((x) => x.id === DLV_T1_V2);
    expect(cached.length).toBeGreaterThan(0);
    expect(cached.every((x) => x.revision === r + 2 && x.redacted)).toBe(true);
  });
});

describe("tasks: an external coding session's approval", () => {
  beforeEach(() => {
    pluginsOn('personal_agent', 'coding_sessions');
    void vi.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  it('its card brings the terminal forward from 会话 ↗ and decides it: a dangerous 批准 asks twice', async () => {
    const { bridge, calls } = install();
    const jump = vi.spyOn(bridge.open, 'jumpToSession');
    mountPage(bridge, `&sel=${A1}`);
    await waitFor(() => expect(document.querySelector('[data-stub="ApprovalCard"]')).not.toBeNull());
    const card = document.querySelector('[data-stub="ApprovalCard"]') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: /^详情/ }));
    fireEvent.click(within(card).getByRole('button', { name: '会话 ↗' }));
    expect(jump).toHaveBeenCalledWith(S_5E10);
    fireEvent.click(within(card).getByRole('button', { name: /^批准/ }));
    expect(writes(calls).some((c) => c.path.startsWith('/approvals/'))).toBe(false);
    await act(() => new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS)));
    await act(async () => fireEvent.click(within(card).getByRole('button', { name: /^确认批准/ })));
    await waitFor(() => expect(writes(calls).filter((c) => c.path === `/approvals/${A1}/decision`)).toHaveLength(1));
  });
});

describe('tasks: a pick on a question answers at once', () => {
  it('a pick on the question under her step sends the answer at once, with no undo hold', async () => {
    const q = pick(QUESTIONS, Q1);
    const { calls } = install();
    const v = view();
    const { deps: d } = mountDetailIn(v, pick(v.tasks, T1));
    expect(screen.getByRole('radio', { name: '包含' }).getAttribute('aria-checked')).toBe('false');
    expect(writes(calls)).toEqual([]);
    await act(async () => fireEvent.click(screen.getByRole('radio', { name: '包含' })));
    await waitFor(() => expect(d.reload).toHaveBeenCalled());
    expect(writes(calls)).toEqual([{ method: 'POST', path: `/agent/interactions/${Q1}/answer`, body: { expected_version: q.revision, answers: { [q.questions[0]!.id]: ['包含'] } } }]);
  });
});

describe('tasks: the kernel name read', () => {
  const runtimeReads = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && c.path.startsWith('/character/runtime')).length;

  it('with every chat plug-in off the page never reads /character/runtime; with 「AI 对话」 on it does', async () => {
    setPlugins({ 'plugins.personal_agent': true, 'plugins.light_ai': false, 'plugins.harness_bridge': false });
    const off = install();
    mountPage(off.bridge, '');
    await waitFor(() => expect(off.calls.some((c) => c.path.startsWith('/tasks'))).toBe(true));
    await act(async () => {});
    expect(runtimeReads(off.calls)).toBe(0);
    cleanup();
    pluginsOn('personal_agent', 'light_ai');
    const on = install();
    mountPage(on.bridge, '');
    await waitFor(() => expect(runtimeReads(on.calls)).toBe(1));
  });
});
