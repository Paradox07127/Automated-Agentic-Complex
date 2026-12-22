import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireSchedule } from '../../src/domain/schedules';
import { NOW } from '../../src/mock/fixtures/clock';
import { S_5E10, T1 } from '../../src/mock/fixtures/ids';
import { resetSchedules } from '../../src/mock/schedules';
import { TasksPage } from '../../src/pages/tasks/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

/** Renders of task rows: each one plays its fade-in hook. */
const rowRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../src/pages/tasks/motion', async (original) => {
  const m = await original<typeof import('../../src/pages/tasks/motion')>();
  return { ...m, useRowIn: (i: number) => (rowRenders.n++, m.useRowIn(i)) };
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
  pluginsReset();
});

/** The fake bridge, with `answer` taking a path's GET before the mock does (`mock` is the mock's reply); undefined passes it on. */
function install(answer: (path: string, mock: () => Promise<AgentdResponse<unknown>>) => Promise<AgentdResponse<unknown>> | undefined) {
  resetSchedules();
  pluginsOn('personal_agent');
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  const read = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string, body?: unknown) =>
    (method === 'GET' ? answer(path, () => read(method, path, body)) : undefined) ?? read(method, path, body)) as typeof bridge.agentd.request);
}

function mountTasks(search: string, bottom: HTMLElement | null = null) {
  const root = createRootRoute({
    component: () => (
      <HeaderSlotContext.Provider value={bottom ? { right: null, action: null, bottom } : null}>
        <TasksPage />
        <ToastHost />
      </HeaderSlotContext.Provider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/tasks?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const list = () => screen.findByRole('region', { name: '任务列表' });
/** The page's floating actions, drawn in the page itself, not in the shell's bottom bar. */
const acts = () => document.querySelector<HTMLElement>('[data-tasks-bar]') ?? document.createElement('div');
const detail = () => screen.getByRole('region', { name: '详情' });

describe('tasks page: the editor choices read apart', () => {
  it('a failed scopes read says 未能读取 with 重试 in the editor and the schedule, and holds 立即运行 of a schedule that needs one', async () => {
    let fail = true;
    const scoped = (mock: () => Promise<AgentdResponse<unknown>>) =>
      mock().then((r) => ({ ...r, body: { schedules: (r.body as { schedules: WireSchedule[] }).schedules.map((s) => (s.schedule_id === 'schedule-1' ? { ...s, scope_id: 'scope-x' } : s)) } }));
    install((path, mock) => (path === '/agent/scopes' && fail ? Promise.resolve({ status: 500, body: { error: 'internal' } }) : path.startsWith('/schedules') ? scoped(mock) : undefined));
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    expect(await within(detail()).findByText('未能读取')).toBeTruthy();
    const run = within(acts()).getByRole('button', { name: '立即运行' });
    expect(run.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(run.getAttribute('aria-describedby') ?? '')?.textContent).toBe('未能读取授权资料，无法确认授权是否仍有效');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    expect(within(form).getByText('未能读取')).toBeTruthy();
    fail = false;
    fireEvent.click(within(form).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(within(form).queryByText('未能读取')).toBeNull());
    expect((within(form).getByLabelText('授权资料') as HTMLSelectElement).selectedOptions[0]?.textContent).toBe('原选项当前不可用');
    bottom.remove();
  });

  it('offers an added folder, which has no expiry, as 授权资料', async () => {
    const folder = { scope_id: 'scope-f', revision: 1, kind: 'directory', roots: [{ path: '/work/reports' }], files: [], output: { path: '/work/out' }, created_at: 1, expires_at: null, revoked: false };
    install((path) => (path === '/agent/scopes' ? Promise.resolve({ status: 200, body: { scopes: [folder] } }) : undefined));
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched&sel=schedule-1', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    const form = await screen.findByRole('form', { name: /编辑定时任务/ });
    await waitFor(() => expect([...(within(form).getByLabelText('授权资料') as HTMLSelectElement).options].map((o) => o.value)).toContain('scope-f'));
    bottom.remove();
  });
});

describe('tasks page: turning 开发者模式 off keeps open editors', () => {
  const bar = () => document.body.appendChild(document.createElement('div'));
  const rows = () => waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull());

  it('turning 开发者模式 off keeps a new draft and an open schedule edit', async () => {
    setDevMode(true);
    install(() => undefined);
    const bottom = bar();
    mountTasks('', bottom);
    await rows();
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    const form = await screen.findByRole('form', { name: '派发任务' });
    fireEvent.change(within(form).getByLabelText('标题'), { target: { value: '迁移桌面层' } });
    act(() => setDevMode(false));
    expect(screen.getByRole('form', { name: '派发任务' })).toBeTruthy();
    expect((within(form).getByLabelText('标题') as HTMLInputElement).value).toBe('迁移桌面层');
    cleanup();
    bottom.remove();
    setDevMode(true);
    const sched = bar();
    mountTasks('&tab=sched&sel=schedule-1', sched);
    await within(await list()).findByText('日报');
    fireEvent.click(within(acts()).getByRole('button', { name: '编辑' }));
    await screen.findByRole('form', { name: /编辑定时任务/ });
    act(() => setDevMode(false));
    expect(screen.getByRole('form', { name: /编辑定时任务/ })).toBeTruthy();
    sched.remove();
  });
});

describe('tasks page: a bare sel waits for its tab', () => {
  it('with only 智能体会话 on, a session named by sel lists at once instead of waiting for schedules it never reads', async () => {
    install(() => undefined);
    setPlugins({ [pluginKey('personal_agent')]: false, [pluginKey('coding_sessions')]: true });
    mountTasks(`&sel=${encodeURIComponent(S_5E10)}`);
    const l = await list();
    await waitFor(() => expect(l.querySelector('[data-row]')).not.toBeNull(), { timeout: 3000 });
    expect(l.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe('tasks page: with 派发任务和定时任务 off', () => {
  const codingOnly = () => setPlugins({ [pluginKey('personal_agent')]: false, [pluginKey('coding_sessions')]: true });

  it('schedules read before it went off are not shown for a sel that names one', async () => {
    install(() => undefined);
    pluginsOn('personal_agent', 'coding_sessions');
    mountTasks('&sel=schedule-1');
    await waitFor(() => expect(within(detail()).getAllByText('日报').length).toBeGreaterThan(0), { timeout: 3000 });
    act(() => codingOnly());
    await waitFor(() => expect(within(detail()).queryAllByText('日报')).toHaveLength(0));
    expect(within(detail()).queryByRole('button', { name: '启用' })).toBeNull();
  });
});

describe('tasks page: moving with the arrow keys', () => {
  it('a rejection note opened on one review is not open on the next one reached by ↑/↓', async () => {
    install(() => undefined);
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks(`&sel=${encodeURIComponent(T1)}`, bottom);
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)).not.toBeNull());
    fireEvent.click(within(acts()).getByRole('button', { name: '驳回' }));
    expect(await screen.findByRole('heading', { name: /^驳回 v/ })).toBeTruthy();
    const rows = [...document.querySelectorAll('[data-row]')].map((r) => r.getAttribute('data-row'));
    const last = rows.indexOf(T1) === rows.length - 1;
    fireEvent.keyDown(document, { key: last ? 'ArrowUp' : 'ArrowDown' });
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)?.getAttribute('aria-pressed')).toBe('false'));
    fireEvent.keyDown(document, { key: last ? 'ArrowDown' : 'ArrowUp' });
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(T1)}"]`)?.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.queryByRole('heading', { name: /^驳回 v/ })).toBeNull();
    bottom.remove();
  });
});

describe('tasks page: the 30 s clock', () => {
  it('redraws only the rows whose words change with the time', async () => {
    let clock = NOW;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const ticks: Array<() => void> = [];
    const every = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => (ms === 30_000 ? (ticks.push(fn), 0) : every(fn, ms))) as typeof setInterval);
    install(() => undefined);
    mountTasks('');
    await waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull());
    const texts = () => [...document.querySelectorAll('[data-row]')].map((r) => r.textContent);
    const before = texts();
    const tick = (ms: number) => {
      clock += ms;
      act(() => ticks.at(-1)?.());
    };
    rowRenders.n = 0;
    tick(1000);
    expect(texts()).toEqual(before);
    expect(rowRenders.n).toBe(0);
    tick(10 * 60_000);
    const after = texts();
    const moved = after.filter((x, i) => x !== before[i]).length;
    expect(moved).toBeGreaterThan(0);
    expect(rowRenders.n).toBe(moved);
  });
});
