// 任务页：一路读取失败不拖垮另一路的下拉选项；带 sel 打开时数据晚到不先说「未找到」。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { C1 } from '../../src/mock/fixtures/ids';
import { resetSchedules } from '../../src/mock/schedules';
import { TasksPage } from '../../src/pages/tasks/Page';
import { HeaderSlotContext } from '../../src/shell/headerSlot';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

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
      <HeaderSlotContext.Provider value={bottom ? { setSub: () => {}, right: null, action: null, bottom } : null}>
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
const detail = () => screen.getByRole('region', { name: '详情' });

describe('tasks page: the editor choices read apart', () => {
  it('a failed scopes read still lists the conversations to report to', async () => {
    install((path) => (path === '/agent/scopes' ? Promise.resolve({ status: 500, body: { error: 'internal' } }) : undefined));
    const bottom = document.body.appendChild(document.createElement('div'));
    mountTasks('&tab=sched', bottom);
    await within(await list()).findByText('日报');
    fireEvent.click(within(bottom).getByRole('button', { name: '新建定时任务' }));
    const form = await screen.findByRole('form', { name: /新建/ });
    const conv = within(form).getByLabelText('关联对话') as HTMLSelectElement;
    await waitFor(() => expect([...conv.options].map((o) => o.value)).toContain(C1));
    bottom.remove();
  });
});

describe('tasks page: a bare sel waits for its tab', () => {
  it('opening a schedule by sel says nothing of 未找到 while the schedules are still on their way', async () => {
    let land: () => void = () => {};
    const late = new Promise<void>((r) => (land = r));
    install((path, mock) => (path.startsWith('/schedules') ? late.then(mock) : undefined));
    mountTasks('&sel=schedule-1');
    await list();
    // The task list lands while the schedules wait.
    await waitFor(() => expect(vi.mocked(window.agenticComplex!.agentd.request).mock.calls.some(([, p]) => p.startsWith('/agent/tasks'))).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
    await act(async () => land());
    // The detail section remounts once the tab is known.
    await waitFor(() => expect(within(detail()).getAllByText('日报').length).toBeGreaterThan(0), { timeout: 3000 });
    expect(screen.queryByText('未在当前列表中找到该项')).toBeNull();
  });
});
