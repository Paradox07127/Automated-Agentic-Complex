import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdConnection, AgentdResponse } from '../../src/bridge/protocol';
import { loadPending, loadRestOfList, loadTasksList } from '../../src/data/tasksBase';
import { WIRE_DELIVERIES, WIRE_TASK_ROWS, WIRE_TASK_RUNS } from '../../src/mock/fixtures';
import { T6 } from '../../src/mock/fixtures/ids';
import { classify, loadTaskExtras, loadTasksBase, TasksLoadError } from '../../src/pages/tasks/useTasksData';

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
  it('classifies 404, disconnected and other failures', () => {
    expect(classify({ status: 200 }, 'connected')).toBeNull();
    expect(classify({ status: 404 }, 'connected')).toBe('not_found');
    expect(classify({ status: 500 }, 'connected')).toBe('other');
    expect(classify({ status: 401 }, 'unauthorized')).toBe('other');
    expect(classify({ status: 0, error: { code: 'offline' } }, 'connected')).toBe('disconnected');
    expect(classify({ status: 0, error: { code: 'route_class' } }, 'connected')).toBe('other');
    expect(classify({ status: 503 }, 'offline')).toBe('disconnected');
  });

  it('404 on /agent/tasks only hides role tasks', async () => {
    install('connected', (path) => (path.startsWith('/agent/tasks?') ? { status: 404, body: null, error: { code: 'not_found' } } : null));
    const base = await loadTasksBase(false, { sessions: true, agent: true });
    expect(base.roleMissing).toBe(true);
    expect(base.offline).toBe(false);
    expect(base.tasks.length).toBeGreaterThan(0);
  });

  it('a failed request while agentd is offline is a disconnect, not an empty list', async () => {
    install('offline', () => ({ status: 0, body: null, error: { code: 'offline' } }));
    expect((await failure(loadTasksBase(false, { sessions: true, agent: true }))).kind).toBe('disconnected');
  });

  it('other failures surface with their status instead of an empty list', async () => {
    install('connected', (path) => (path === '/sessions' ? { status: 500, body: null, error: { code: 'internal', detail: 'boom' } } : null));
    const e = await failure(loadTasksBase(false, { sessions: true, agent: true }));
    expect(e.kind).toBe('other');
    expect(e.message).toBe('读取任务失败：后台服务处理出错');
    expect(e.code).toBe('internal');
  });

  it('data the bridge still serves while offline is kept and marked offline', async () => {
    install('offline');
    const base = await loadTasksBase(false, { sessions: true, agent: true });
    expect(base.offline).toBe(true);
    expect(base.tasks.length).toBeGreaterThan(0);
  });
});

describe('task page reads split', () => {
  it('the pending read asks only /approvals and /agent/interactions', async () => {
    const paths: string[] = [];
    install('connected', (path) => {
      paths.push(path);
      return null;
    });
    const p = await loadPending();
    expect(paths.sort()).toEqual(['/agent/interactions', '/approvals']);
    expect(p.approvals.length + p.questions.length).toBeGreaterThan(0);
  });

  it('a pending read failure names 待处理 and keeps the cause apart', async () => {
    install('connected', (path) => (path === '/approvals' || path === '/agent/interactions' ? { status: 500, body: null, error: { code: 'internal' } } : null));
    const e = await failure(loadPending());
    expect(e.message).toBe('读取待处理失败：后台服务处理出错');
    expect(e.reason).toBe('后台服务处理出错');
  });

  it('a failed /approvals is the pending read failing when it is the only one read', async () => {
    install('connected', (path) => (path === '/approvals' ? { status: 500, body: null, error: { code: 'internal' } } : null));
    const e = await failure(loadPending({ approvals: true, interactions: false }));
    expect(e.message).toBe('读取待处理失败：后台服务处理出错');
  });

  it('a failed /agent/interactions keeps the approvals and carries its error', async () => {
    install('connected', (path) => (path === '/agent/interactions' ? { status: 500, body: null, error: { code: 'internal' } } : null));
    const p = await loadPending();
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
    const read = loadPending();
    await new Promise((r) => setTimeout(r, 0));
    clock += 3000;
    answer({ status: 200, body: { requests: [] } });
    const p = await read;
    const w = wire.approvals[0]!;
    expect(p.approvals.find((a) => a.id === w.request_id)?.since).toBe(1_000_000 - (w.window_s - w.seconds_left) * 1000);
  });

  it("a task's failure comes from its own runs, read by id, not from the newest 50", async () => {
    const failed = { ...WIRE_TASK_RUNS.find((r) => r.run_id === 'run-0f11')!, result: { error: 'timeout' } };
    install('connected', (path) => {
      if (path === '/agent/runs') return { status: 200, body: { runs: [] } };
      if (path === '/agent/runs?run_id=run-0f11') return { status: 200, body: { runs: [failed] } };
      return null;
    });
    const extras = await loadTaskExtras({ id: T6 }, false);
    expect(extras.failure).toEqual({ reason: '运行超时' });
    expect(extras.runs.map((r) => r.run_id)).toEqual(['run-0f11']);
  });

  it('the list reads the first page of tasks and deliveries; the rest joins it later', async () => {
    const t6 = WIRE_TASK_ROWS.find((r) => r.canonical_task_id === T6)!;
    const [d1, ...ds] = WIRE_DELIVERIES;
    const paths: string[] = [];
    install('connected', (path) => {
      paths.push(path);
      if (path === '/agent/tasks?limit=100') return { status: 200, body: { tasks: WIRE_TASK_ROWS.filter((r) => r !== t6), next_cursor: 'p2' } };
      if (path === '/agent/tasks?limit=100&cursor=p2') return { status: 200, body: { tasks: [t6], next_cursor: null } };
      if (path === '/agent/deliveries?limit=100') return { status: 200, body: { deliveries: [d1], next_cursor: 'd2' } };
      if (path === '/agent/deliveries?limit=100&cursor=d2') return { status: 200, body: { deliveries: ds, next_cursor: null } };
      return null;
    });
    const first = await loadTasksList(false, { sessions: true, agent: true });
    expect(first.next).toEqual({ tasks: 'p2', deliveries: 'd2' });
    expect(first.tasks.some((t) => t.id === T6)).toBe(false);
    expect(paths.some((p) => p.includes('cursor='))).toBe(false);
    expect(paths).not.toContain('/approvals');
    const all = await loadRestOfList(first, false);
    expect(all.next).toEqual({ tasks: null, deliveries: null });
    expect(all.tasks.some((t) => t.id === T6)).toBe(true);
    expect(paths.filter((p) => p.startsWith('/agent/tasks?') || p.startsWith('/agent/deliveries?')).sort()).toEqual([
      '/agent/deliveries?limit=100',
      '/agent/deliveries?limit=100&cursor=d2',
      '/agent/tasks?limit=100',
      '/agent/tasks?limit=100&cursor=p2',
    ]);
  });
});

describe('loadPending with plug-ins off', () => {
  it('loadPending skips /approvals and /agent/interactions when their plug-ins are off', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const req = vi.spyOn(bridge.agentd, 'request');
    window.agenticComplex = bridge;
    const p = await loadPending({ approvals: false, interactions: false });
    expect(p.approvals).toEqual([]);
    expect(p.questions).toEqual([]);
    expect(req).not.toHaveBeenCalled();
  });
});
