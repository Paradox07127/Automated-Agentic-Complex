// 记忆页的未通电态：项目 / 回顾 的插件关着时页签照常在，选中后整页已关闭并跳到那个开关；后台断开时档案整页未接入，按钮重启后台。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { MemoryPage } from '../../src/pages/memory/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  window.location.hash = '';
});

function mount(search = '') {
  window.location.hash = `#/memory?still=1${search}`;
  const root = createRootRoute({ component: MemoryPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const T = { timeout: 3000 };
const tab = (name: string) => screen.findByRole('tab', { name: new RegExp(`^${name}`) }, T);
const board = () => document.querySelector<HTMLElement>('[data-stub="PowerState"][data-mode="page"]');
const hashQuery = () => new URLSearchParams(window.location.hash.slice(window.location.hash.indexOf('?') + 1));

describe('记忆页未通电', () => {
  it('keeps 项目 closed while 每日简报 is on but another switch it needs is off, and names that switch', async () => {
    pluginsOn('daily_brief', 'screen_awareness');
    mount();
    fireEvent.click(await tab('项目'));
    const status = await screen.findByRole('status', { name: '智能体会话' }, T);
    expect(within(status).getByText('已关闭')).toBeTruthy();
    expect(within(status).getByText(/智能体会话尚未开启。请在「功能」中/)).toBeTruthy();
    fireEvent.click(within(status).getByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toMatch(/^#\/features\?/);
    expect(hashQuery().get('item')).toBe('plugins.coding_sessions');
  });

  it('keeps 项目 closed while 自动记录 is paused, and 继续记录 resumes it', async () => {
    pluginsOn('daily_brief', 'screen_awareness', 'coding_sessions', 'light_ai');
    const put = vi.spyOn(getBridge().agentd, 'request');
    mount('&demo=paused&view=projects');
    const status = await screen.findByRole('status', { name: '自动记录' }, T);
    expect(within(status).getByText(/本页右上角/)).toBeTruthy();
    fireEvent.click(within(status).getByRole('button', { name: /继续记录/ }));
    expect(put).toHaveBeenCalledWith('PUT', '/memory/paused', { paused: false }, undefined);
  });

  it('with the backend gone 档案 reads 未接入 instead of an error bar, and 重启后台 restarts agentd', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string) =>
      path.startsWith('/memory?') || path === '/memory'
        ? Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: 'agentd 没有响应' } })
        : read(method, path)) as typeof bridge.agentd.request);
    const restart = vi.spyOn(bridge.supervisor, 'restart');
    mount();
    const status = await screen.findByRole('status', { name: '后台服务' }, T);
    expect(within(status).getByText('未接入')).toBeTruthy();
    expect(board()?.getAttribute('data-state')).toBe('unlinked');
    expect(screen.queryByText(/没有读到记忆/)).toBeNull();
    fireEvent.click(within(status).getByRole('button', { name: /重启后台/ }));
    expect(restart).toHaveBeenCalledWith('agentd');
  });

  it('重启后台服务 shows it is restarting, and a failed restart says why and offers the diagnostics page', async () => {
    const bridge = getBridge();
    const read = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: 'GET', path: string) =>
      path.startsWith('/memory?') || path === '/memory'
        ? Promise.resolve({ status: 0, body: null, error: { code: 'offline', detail: 'agentd 没有响应' } })
        : read(method, path)) as typeof bridge.agentd.request);
    let fail: ((e: unknown) => void) | null = null;
    vi.spyOn(bridge.supervisor, 'restart').mockImplementation(() => new Promise<void>((_, reject) => (fail = reject)));
    mount();
    render(<ToastHost />);
    const status = await screen.findByRole('status', { name: '后台服务' }, T);
    fireEvent.click(within(status).getByRole('button', { name: /重启后台/ }));
    expect(within(status).getByRole('button', { name: /正在重启/ })).toBeTruthy();
    await act(async () => fail?.({ code: 'agentd_exit', detail: 'exit 1' }));
    expect(await screen.findByText(/未能重启后台服务：后台服务意外退出/)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '查看诊断' }));
    expect(window.location.hash).toMatch(/^#\/diag/);
  });
});
