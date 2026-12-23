import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdConnection, AgentdResponse } from '../../src/bridge/protocol';
import { loadPending, loadTasksList, TasksLoadError } from '../../src/data/tasksBase';
import { WIRE_RUNS } from '../../src/mock/fixtures';
import { T3, T6 } from '../../src/mock/fixtures/ids';
import { loadTaskExtras } from '../../src/pages/tasks/useTasksData';

/** Fake bridge whose agentd answers `override(path)` when it returns a response, else the normal mock. */
function install(conn: AgentdConnection, override: (path: string) => AgentdResponse<unknown> | null = () => null) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const real = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'connection').mockResolvedValue(conn);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => (override(path) ?? (await real(method, path, body))) as never);
  window.agenticComplex = bridge;
}

async function failure(p: Promise<unknown>): Promise<TasksLoadError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(TasksLoadError);
  return e as TasksLoadError;
}

afterEach(() => {
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('task page load errors', () => {
  it('a failed request while agentd is offline is a disconnect, not an empty list', async () => {
    install('offline', () => ({ status: 0, body: null, error: { code: 'offline' } }));
    expect((await failure(loadTasksList(false, { sessions: true, agent: true }))).kind).toBe('disconnected');
  });
});

describe('task page reads split', () => {
  it('a failed /agent/interactions keeps the approvals and carries its error', async () => {
    install('connected', (path) => (path === '/agent/interactions' ? { status: 500, body: null, error: { code: 'internal' } } : null));
    const p = await loadPending({ approvals: true, interactions: true });
    expect(p.approvals.length).toBeGreaterThan(0);
    expect(p.questions).toEqual([]);
    expect(p.failed?.message).toBe('读取待处理失败：后台服务处理出错');
  });

  it("an approval's countdown starts when /approvals answers, not after the slower read", async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    let answer!: (r: AgentdResponse<unknown>) => void;
    const slow = new Promise<AgentdResponse<unknown>>((resolve) => (answer = resolve));
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('connected');
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => (path === '/agent/interactions' ? await slow : await real(method, path, body)) as never);
    window.agenticComplex = bridge;
    const wire = (await real('GET', '/approvals')).body as { approvals: Array<{ request_id: string; window_s: number; seconds_left: number }> };
    const read = loadPending({ approvals: true, interactions: true });
    await new Promise((r) => setTimeout(r, 0));
    clock += 3000;
    answer({ status: 200, body: { requests: [] } });
    const p = await read;
    const w = wire.approvals[0]!;
    expect(p.approvals.find((a) => a.id === w.request_id)?.since).toBe(1_000_000 - (w.window_s - w.seconds_left) * 1000);
  });

  it("a running task whose run is older than the newest 50 runs still has its live run, so it can be stopped", async () => {
    install('connected', (path) => (path === '/agent/runs' ? { status: 200, body: { runs: WIRE_RUNS.filter((r) => r.run_id !== 'run-9c1e') } } : null));
    const base = await loadTasksList(false, { sessions: true, agent: true });
    expect(base.activeRuns[T3]?.run_id).toBe('run-9c1e');
  });
});

describe('what the detail adds to a task', () => {
  it('its newest plan and why the last run failed, in one request', async () => {
    const asked: string[] = [];
    const detail = { run_ids: ['run-2', 'run-1'], steps: [{ text: '读资料', status: 'completed' }], failed: { error: 'timeout', failure: null }, interrupted_reason: null };
    install('connected', (path) => (asked.push(path), path.endsWith('/detail') ? { status: 200, body: detail } : null));
    const read = await loadTaskExtras(T6);
    expect(read.steps.map((s) => s.text)).toEqual(['读资料']);
    expect(read.failure?.reason).toContain('超时');
    expect(asked).toHaveLength(1);
  });
});
