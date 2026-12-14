// 总览：01 待处理、02 进行中，读数和跳转。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { exampleRoutes } from '../../src/bridge/fake/endpoints';
import { sortPending } from '../../src/domain';
import { mockRoutes } from '../../src/mock';
import { APPROVALS, NOW, pick } from '../../src/mock/fixtures';
import { A2 } from '../../src/mock/fixtures/ids';
import { codeCounts, nextReminder, runRows, type RunRow } from '../../src/pages/overview/briefModel';
import type { OverviewSnapshot } from '../../src/pages/overview/load';
import { loadBrief, type OverviewBrief } from '../../src/pages/overview/loadBrief';
import { PendingSection } from '../../src/pages/overview/PendingSection';
import { RunningSection } from '../../src/pages/overview/RunningSection';
import { loadOverview } from './overviewReads';

const noop = async () => {};
/** A section read that has answered. */
const READY = { status: 'success', data: true } as const;
let snap: OverviewSnapshot;
let brief: OverviewBrief;

beforeAll(async () => {
  const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
  const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => dispatch(method, path, body));
  snap = await loadOverview(null, false);
  brief = await loadBrief(NOW);
  spy.mockRestore();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // Folds remember their state for the session.
  sessionStorage.clear();
});

describe(' brief reads', () => {
  it('never reads the whole /memory to count today’s facts', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    const spy = vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) => dispatch(method, path, body));
    await loadBrief(NOW);
    expect(spy.mock.calls.some(([, p]) => p.startsWith('/memory'))).toBe(false);
    spy.mockRestore();
  });

  it('a conversation whose turns could not be read says so, not 尚未回复', async () => {
    const dispatch = createDispatcher([...exampleRoutes, ...mockRoutes]);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((method, path, body) =>
      /^\/conversations\/[^/]+\/turns$/.test(path) ? Promise.resolve({ status: 500, body: null, error: { code: 'internal_error', detail: 'internal_error' } }) : dispatch(method, path, body));
    const convs = (await loadBrief(NOW)).convs!;
    expect(convs.length).toBeGreaterThan(0);
    expect(convs.every((c) => c.last === undefined)).toBe(true);
    const c = convs[0]!;
    render(<RunningSection q={READY} rows={[{ k: 'conv', id: c.id, conv: c }]} convs={1} code={undefined} activeRuns={{}} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByText('未能读取回复')).toBeTruthy();
    expect(screen.queryByText('尚未回复')).toBeNull();
  });

  it('the role band line comes from /diag/state: app, body and observation sources', () => {
    expect(snap.role?.app).toBe('Terminal');
    expect(snap.role?.doing).toBe('坐着');
    expect(snap.role?.sources).toContain('窗口文字');
  });
});

describe(' brief model', () => {
  it('the summary parts: coding sessions by state and the next armed reminder', () => {
    const n = codeCounts(snap);
    expect(n.running + n.waiting + n.done).toBe(n.total);
    expect(nextReminder(snap.reminders, NOW)?.title).toBe('交报销单');
  });

  it('02 puts a conversation mid-turn first and counts conversations and coding sessions', () => {
    const r = runRows(snap, brief.convs ?? []);
    expect(r.rows[0]?.k).toBe('conv');
    expect(r.rows.every((x) => x.k !== 'conv' || x.conv.busy)).toBe(true);
    expect(r.rows.every((x) => x.k !== 'code' || x.session.state !== 'idle')).toBe(true);
    expect(r.code).toBe(r.rows.filter((x) => x.k === 'code').length);
  });
});

describe(' 01 待处理', () => {
  const props = { q: READY, now: NOW, at: NOW, go: noop };

  it('lists every item as one row with its state; no card decides here, 去任务页处理 selects the first on the tasks page', () => {
    const items = sortPending(snap.pending);
    const go = vi.fn();
    const { container } = render(<PendingSection {...props} items={items} go={go} />);
    expect(container.querySelectorAll('[data-stub="Paper"], [data-stub="ApprovalCard"]')).toHaveLength(0);
    const rows = container.querySelectorAll('[data-pending-row]');
    expect(rows).toHaveLength(items.length);
    for (const r of rows) expect(r.getAttribute('data-nav-target')).toBe(`item-${r.getAttribute('data-pending-row')}`);
    fireEvent.click(screen.getByRole('button', { name: '去任务页处理' }));
    expect(items[0]?.kind).toBe('approval');
    expect(go).toHaveBeenLastCalledWith({ page: 'tasks', sel: items[0]?.id });
  });

  it('a dangerous request is red; a row selects that request on the tasks page', () => {
    const a = { ...pick(APPROVALS, A2), dangerous: true, task_id: 't-9' };
    const go = vi.fn();
    const { container } = render(<PendingSection {...props} items={[a]} go={go} />);
    expect(container.querySelector('[data-tone="danger"]')).not.toBeNull();
    expect(container.textContent).toContain('危险 │ 待批准');
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${a.title}`) }));
    expect(go).toHaveBeenCalledWith({ page: 'tasks', sel: a.id });
  });

  it('nothing waiting says so in one line', () => {
    render(<PendingSection {...props} items={[]} />);
    expect(screen.getByText('当前没有待处理事项')).toBeTruthy();
  });
});

describe(' 02 进行中', () => {
  it('shows at most 3 rows and folds the rest into 另有 N 个, its titles as the summary', () => {
    const conv = (i: number): RunRow => ({ k: 'conv', id: `c${i}`, conv: { id: `c${i}`, title: `闲聊 ${i}`, busy: true, updated_at: NOW - 60_000, turn_count: 1, turns: [], last: '好' } });
    const rows = [1, 2, 3, 4, 5].map(conv);
    const go = vi.fn();
    const { container } = render(<RunningSection q={READY} rows={rows} convs={5} code={0} activeRuns={{}} now={NOW} lost={false} go={go} onJumpSession={noop} />);
    expect(container.querySelectorAll('[data-run]').length).toBe(3);
    const fold = screen.getByRole('button', { name: /另有 2 项/ });
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('闲聊 4 │ 闲聊 5');
    fireEvent.click(fold);
    expect(container.querySelectorAll('[data-run]').length).toBe(5);
    expect(go).not.toHaveBeenCalled();
  });

  it('keeps 另有 N 个 shut when a folded row waits on you: 01 待处理 holds what it asks', () => {
    const r = runRows(snap, brief.convs ?? []);
    expect(r.rows.length).toBeGreaterThan(3);
    expect(r.rows.slice(3).some((x) => x.k === 'code' && x.session.state.startsWith('awaiting'))).toBe(true);
    const { container } = render(<RunningSection q={READY} rows={r.rows} convs={r.convs} code={r.code} activeRuns={snap.active_runs} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByRole('button', { name: new RegExp(`另有 ${r.rows.length - 3} 项`) }).getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('[data-run]').length).toBe(3);
  });

  it('a role task with no tool or step names only its kind, not the status its right side shows', () => {
    const task = runRows(snap, brief.convs ?? []).rows.find((x) => x.k === 'task')!;
    render(<RunningSection q={READY} rows={[task]} convs={0} code={0} activeRuns={{}} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByText('角色任务')).toBeTruthy();
    expect(screen.queryByText(/│ 执行中/)).toBeNull();
  });

  it('without coding sessions a ghost row says so', () => {
    render(<RunningSection q={READY} rows={[]} convs={0} code={0} activeRuns={{}} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByText('当前没有智能体会话')).toBeTruthy();
  });
});

describe(' 02 进行中 empty', () => {
  it('with coding sessions off and nothing running it says so instead of an empty list', () => {
    render(<RunningSection q={READY} rows={[]} convs={0} code={undefined} activeRuns={{}} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByRole('region', { name: '进行中' })).toBeTruthy();
    expect(screen.getByText('现在没有进行中的事')).toBeTruthy();
  });
});

describe(' 02 进行中 durations', () => {
  it('a row that started this second reads 刚刚开始, not 0 秒', () => {
    const own = snap.sessions.find((x) => x.own)!;
    render(<RunningSection q={READY} rows={[{ k: 'code', id: own.id, session: own, started: NOW }]} convs={0} code={1} activeRuns={{}} now={NOW} lost={false} go={noop} onJumpSession={noop} />);
    expect(screen.getByText('刚刚开始')).toBeTruthy();
    expect(screen.queryByText('0 秒')).toBeNull();
  });
});
