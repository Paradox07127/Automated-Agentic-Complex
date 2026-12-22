// Overview wiring: the page's reads, writes and feed against agentd's real shapes.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey, fromInteraction, sortPending, type Approval, type Question } from '../../src/domain';
import { mockRoutes, type MockRoute } from '../../src/mock';
import { MINUTE, NOW, WIRE_CHARACTER_STATE, WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_INTERACTION_APPROVAL, WIRE_INTERACTIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { A1, A2, A3, DLV_T1_V2, Q1, Q_APPROVAL, T1 } from '../../src/mock/fixtures/ids';
import { runtimeOf, withRuntime } from '../../src/pages/overview/kernel';
import { clock, readSnapshot, type OverviewSnapshot } from '../../src/pages/overview/load';
import { useOverview, type OverviewScope } from '../../src/pages/overview/useOverview';
import { useOverviewActions } from '../../src/pages/overview/useOverviewActions';
import { loadOverview } from './overviewReads';
import { pluginsOn, pluginsReset } from './plugins';

/** The other pages' routes for these reads, answered here in agentd's shapes. */
const WIRE_SIDE: MockRoute[] = [
  { method: 'GET', path: '/character/state', handler: () => ({ status: 200, body: WIRE_CHARACTER_STATE }) },
  { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: WIRE_RUNTIME }) },
  { method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: { budget: WIRE_DIAG_BUDGET, gate: WIRE_DIAG_GATE, connections: WIRE_DIAG_CONNECTIONS } }) },
];

/** `hold(path)` keeps a request waiting until it answers its own promise; it answers immediately with `null`. */
function serve(extra: MockRoute[] = [], hold: (path: string) => Promise<void> | null = () => null) {
  const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes, ...WIRE_SIDE, ...extra]);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
    await hold(path);
    return dispatch(method, path, body);
  });
}

function gate() {
  let open: () => void = () => {};
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open: () => act(() => open()) };
}

// 进行中 reads only with 智能体会话 and 派发任务与定时任务 on.
beforeEach(() => pluginsOn());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

describe('overview reads', () => {
  it('shows pending from the snapshot parts: approvals, the open question and the unreviewed delivery', async () => {
    serve();
    const s = await loadOverview(null, false);
    expect(s.seq).toBe('7c1e0a42-18422');
    expect(sortPending(s.pending).map((p) => p.id)).toEqual([A1, A2, A3, Q1, `r-${DLV_T1_V2}`]);
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // seconds_left 23 of a 55 s window, read at NOW: it opened 32 s ago.
    expect(a2.since).toBe(NOW - 32_000);
    expect(a2.generation).toBe(7);
  });

  it('a side read that fails or cannot be read blanks only its region', async () => {
    serve([{ method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: {} }) }]);
    const s = withRuntime(await loadOverview('ov2-lane-error', false), runtimeOf(WIRE_RUNTIME));
    expect(s.quota).toBeNull();
    expect(s.health).toBeNull();
    expect(s.diag_error).toBe('回复无法读取');
    expect(s.kernel?.runtime.id).toBe('codex');
    expect(s.day.lane_errors).toEqual({ code: '读取智能体记录失败：后台服务处理出错（500）' });
    expect(s.pending).toHaveLength(5);
  });
});

async function snap(): Promise<OverviewSnapshot> {
  serve();
  const s = await loadOverview(null, false);
  vi.restoreAllMocks();
  return s;
}

function actions(s: OverviewSnapshot, extra: MockRoute[] = []) {
  const spy = serve(extra);
  const toast = vi.fn();
  const refetch = vi.fn();
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOverviewActions(s, NOW, toast, refetch), { wrapper });
  return { spy, toast, refetch, client, hook };
}

describe('overview writes', () => {
  it('decides a hook approval with its generation and a character approval through its interaction', async () => {
    const s = await snap();
    const { spy, hook } = actions(s);
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // The decisions settle with agentd's reply; the request goes out at once.
    act(() => void hook.result.current.onApprove(a2, 'allow'));
    expect(spy).toHaveBeenCalledWith('POST', `/approvals/${A2}/decision`, { generation: 7, decision: 'allow' }, undefined);
    const q = fromInteraction(WIRE_INTERACTION_APPROVAL, NOW) as Question;
    act(() => void hook.result.current.onAnswer(q, '拒绝'));
    expect(spy).toHaveBeenCalledWith('POST', `/agent/interactions/${Q_APPROVAL}/answer`, { expected_version: 1, answers: { decision: ['拒绝'] } }, undefined);
  });

  it('a 409 on a decision says it was settled elsewhere and reads again', async () => {
    const s = await snap();
    const { toast, refetch, hook } = actions(s, [{ method: 'POST', path: '/approvals/:id/decision', handler: () => ({ status: 409, body: { ok: false, error: 'generation_mismatch' } }) }]);
    act(() => void hook.result.current.onApprove(s.pending.find((p) => p.id === A2) as Approval, 'deny'));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith('提交决定：已在其他位置更新，已重新读取', { severity: 'warning' });
  });

  it('an answer saved with resume_required offers 继续, which posts the continue with the revision agentd lists now', async () => {
    const s = await snap();
    const { spy, toast, hook } = actions(s, [
      { method: 'POST', path: '/agent/interactions/:id/answer', handler: () => ({ status: 200, body: { ...WIRE_INTERACTIONS[0]!, revision: 3, resume_required: true } }) },
      { method: 'GET', path: '/agent/interactions', handler: () => ({ status: 200, body: { requests: [{ ...WIRE_INTERACTIONS[0]!, state: 'answered', revision: 5 }] } }) },
      { method: 'POST', path: '/agent/interactions/:id/continue', handler: () => ({ status: 202, body: {} }) },
    ]);
    await act(() => hook.result.current.onReply(s.pending.find((p) => p.id === Q1) as Question, { scope: ['包含'] }));
    const offered = toast.mock.calls.flatMap(([, o]) => (o?.action ? [o.action as { label: string; onClick: () => void }] : []));
    expect(offered.map((x) => x.label)).toEqual(['继续']);
    act(() => offered[0]!.onClick());
    await waitFor(() => expect(spy).toHaveBeenCalledWith('POST', `/agent/interactions/${Q1}/continue`, { expected_version: 5 }, undefined));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已继续执行'));
  });

  it('resumes through the three PUT /observation routes and shows what agentd answered', async () => {
    const s = await snap();
    const { spy, hook } = actions({ ...s, pause: { paused_until: NOW + 60 * MINUTE, quiet_until: NOW + 30 * MINUTE, meeting: true } });
    await waitFor(() => expect(hook.result.current.pause.meeting).toBe(true));
    act(() => hook.result.current.onResume('observe'));
    act(() => hook.result.current.onResume('quiet'));
    act(() => hook.result.current.onResume('meeting'));
    expect(spy).toHaveBeenCalledWith('PUT', '/observation/paused', { minutes: 0 }, undefined);
    expect(spy).toHaveBeenCalledWith('PUT', '/observation/quiet', { until: null }, undefined);
    expect(spy).toHaveBeenCalledWith('PUT', '/observation/meeting', { on: false }, undefined);
    await waitFor(() => expect(hook.result.current.pause).toEqual({ paused_until: null, quiet_until: null, meeting: false }));
    expect('onPause' in hook.result.current).toBe(false);
  });
});

describe('overview feed', () => {
  function live(hold?: (path: string) => Promise<void> | null, scope?: OverviewScope, client = createQueryClient()) {
    const spy = serve([], hold);
    let emit: (e: StreamEvent) => void = () => {};
    let reload: () => void = () => {};
    const feed = vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((onEvent, onReload) => {
      emit = onEvent;
      reload = onReload;
      return () => {};
    });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useOverview(null, null, scope), { wrapper });
    const snapshots = () => spy.mock.calls.filter(([, p]) => p.startsWith('/agent/snapshot')).length;
    const send = (event: string, data: unknown) => act(() => emit({ event, id: null, data: JSON.stringify(data) }));
    const raw = (event: string, data: string) => act(() => emit({ event, id: null, data }));
    return { hook, spy, feed, client, snapshots, send, raw, reload: () => act(() => reload()) };
  }

  it('shows no cached brief and holds no feed for the parts its scope has off', async () => {
    const client = createQueryClient();
    serve();
    // Read while 日报与简报 and the snapshot's owners were on.
    client.setQueryData(['overview', null, 'work', 'snapshot'], await readSnapshot(null, false));
    client.setQueryData(['overview', null, 'brief'], { episodes: [], convs: [] });
    const { hook, feed } = live(undefined, { snapshot: false, running: true, brief: false }, client);
    await waitFor(() => expect(hook.result.current.reads.running.data).toBeDefined());
    expect(hook.result.current.brief).toBeUndefined();
    // The shared runtime entry's notice follower (data/runtime.ts) subscribes without a snapshot cursor.
    expect(feed.mock.calls.filter(([, , afterSeq]) => afterSeq !== undefined)).toEqual([]);
  });

  it('subscribes after the snapshot cursor <stream_epoch>-<seq> and lays plans and tools over the live runs', async () => {
    const { hook, feed, send } = live();
    await waitFor(() => expect(hook.result.current.q.data).toBeDefined());
    await waitFor(() => expect(feed).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), '7c1e0a42-18422'));
    send('plan', { run_id: 'run-8d03', revision: 3, title: '周报', status: 'in_progress', steps: [{ text: '按项目重写', status: 'completed' }, { text: '生成统计表', status: 'in_progress' }] });
    const item = { run_id: 'run-8d03', item_id: 'i1', kind: 'tool_call', phase: null, name: 'Bash · python 统计', summary: null, parent_item_id: null, conversation_id: 'conv-1', generation: 1, item_seq: 4, at: 1 };
    send('agent_item', { ...item, status: 'started' });
    const run = hook.result.current.activeRuns[T1]!;
    expect(run.plan?.steps.map((x) => [x.text, x.status])).toEqual([
      ['按项目重写', 'completed'],
      ['生成统计表', 'in_progress'],
    ]);
    expect(run).toMatchObject({ tool: 'Bash · python 统计', state: 'running_tool' });
    send('agent_item', { ...item, status: 'delta' });
    expect(hook.result.current.activeRuns[T1]).toMatchObject({ tool: 'Bash · python 统计', state: 'running_tool' });
    send('agent_item', { ...item, status: 'completed' });
    expect(hook.result.current.activeRuns[T1]!.tool).toBeUndefined();
    expect(hook.result.current.activeRuns[T1]!.state).toBe('running');
    send('plan', { run_id: 'run-8d03', revision: 2, steps: [] });
    expect(hook.result.current.activeRuns[T1]!.plan?.revision).toBe(3);
  });

  it('drops a run’s plan once the reads no longer list the run', async () => {
    const { hook, feed, send } = live();
    await waitFor(() => expect(feed).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), '7c1e0a42-18422'));
    send('plan', { run_id: 'run-8d03', revision: 3, title: '周报', steps: [{ text: '按项目重写', status: 'in_progress' }] });
    expect(hook.result.current.activeRuns[T1]!.plan?.revision).toBe(3);
    const base = createDispatcher([...exampleRoutes, ...mockRoutes, ...WIRE_SIDE]);
    let gone = true;
    serve([{ method: 'GET', path: '/agent/runs', handler: async () => {
      const r = (await base<{ runs: Array<{ run_id: string }> }>('GET', '/agent/runs')).body!;
      return { status: 200, body: gone ? { runs: r.runs.filter((x) => x.run_id !== 'run-8d03') } : r };
    } }]);
    send('agent_run', { run_id: 'run-8d03', kind: 'completed' });
    await waitFor(() => expect(hook.result.current.activeRuns[T1]).toBeUndefined());
    gone = false;
    send('agent_run', { run_id: 'run-8d03', kind: 'running' });
    await waitFor(() => expect(hook.result.current.activeRuns[T1]).toBeDefined());
    expect(hook.result.current.activeRuns[T1]!.plan).toBeNull();
  });

  it('keeps showing a tool call of the run that is still open after another one of it completes', async () => {
    const { hook, feed, send } = live();
    await waitFor(() => expect(feed).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), '7c1e0a42-18422'));
    const item = { run_id: 'run-8d03', kind: 'tool_call', phase: null, summary: null, parent_item_id: null, conversation_id: 'conv-1', generation: 1, at: 1 };
    send('agent_item', { ...item, item_id: 'a', item_seq: 1, name: 'Read', status: 'started' });
    send('agent_item', { ...item, item_id: 'b', item_seq: 2, name: 'Bash', status: 'started' });
    send('agent_item', { ...item, item_id: 'a', item_seq: 1, name: 'Read', status: 'delta' });
    expect(hook.result.current.activeRuns[T1]).toMatchObject({ tool: 'Bash', state: 'running_tool' });
    send('agent_item', { ...item, item_id: 'a', item_seq: 1, name: 'Read', status: 'completed' });
    expect(hook.result.current.activeRuns[T1]).toMatchObject({ tool: 'Bash', state: 'running_tool' });
    send('agent_item', { ...item, item_id: 'b', item_seq: 2, name: 'Bash', status: 'completed' });
    expect(hook.result.current.activeRuns[T1]!.tool).toBeUndefined();
  });

  it('an event that lands while a read is under way reads again once that read ends', async () => {
    let held: ReturnType<typeof gate> | null = null;
    const { hook, snapshots, send } = live((p) => (p.startsWith('/agent/snapshot') && held ? held.wait : null));
    await waitFor(() => expect(hook.result.current.q.data).toBeDefined());
    await waitFor(() => expect(hook.result.current.q.isFetching).toBe(false));
    const n = snapshots();
    held = gate();
    const first = held;
    send('agent_run', { run_id: 'run-8d03', kind: 'verifying' });
    await waitFor(() => expect(snapshots()).toBe(n + 1));
    expect(hook.result.current.q.isFetching).toBe(true);
    send('agent_run', { run_id: 'run-8d03', kind: 'completed' });
    send('delivery', { action: 'produced' });
    held = null;
    first.open();
    await waitFor(() => expect(snapshots()).toBe(n + 2));
    await waitFor(() => expect(hook.result.current.q.isFetching).toBe(false));
    expect(snapshots()).toBe(n + 2);
  });

  it('marks today’s /brief/day stale on a task event, so 每日简报 reads it again', async () => {
    const { hook, client, send } = live();
    await waitFor(() => expect(hook.result.current.q.data).toBeDefined());
    const key = ['brief', 'day', dayKey(clock())];
    client.setQueryData(key, {});
    send('task', { id: T1 });
    await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
  });

  it('reads the snapshot again when a page comes back to a cached one, so its clock starts from now', async () => {
    const client = createQueryClient();
    serve();
    client.setQueryData(['overview', null, 'work', 'snapshot'], await readSnapshot(null, false));
    vi.restoreAllMocks();
    const { snapshots } = live(undefined, undefined, client);
    await waitFor(() => expect(snapshots()).toBe(1));
  });

  it('ignores malformed JSON in plan and agent_item feed events', async () => {
    const { hook, raw } = live();
    await waitFor(() => expect(hook.result.current.q.data).toBeDefined());
    expect(() => raw('plan', '{not json')).not.toThrow();
    expect(() => raw('agent_item', '{not json')).not.toThrow();
  });
});
