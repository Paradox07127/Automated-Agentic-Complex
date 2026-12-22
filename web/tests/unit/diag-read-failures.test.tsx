// A failed read on 诊断 and 记忆 › 管线 says it could not read, not that there is nothing; the pipeline re-reads on memory events.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';

/** The fake bridge, with every GET whose path starts with one of `failing` answered 500. */
function install(...failing: string[]): AgenticComplexBridge {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const bridge: AgenticComplexBridge = {
    ...fake,
    agentd: { ...fake.agentd, request: async (m, p, b) => (m === 'GET' && failing.some((f) => p.startsWith(f)) ? { status: 500, body: null } : fake.agentd.request(m, p, b)) },
  };
  window.agenticComplex = bridge;
  return bridge;
}

function mount(component: RouteComponent, search: string, client: QueryClient = createQueryClient()) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('diag read failures', () => {
  it('行为决策 with agentd gone offers 重启后台服务, which asks first and restarts only on yes', async () => {
    const bridge = install();
    vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('offline');
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue(undefined as never);
    mount(DiagPage, '&tab=behavior');
    const bar = await screen.findByText(/后台服务未运行 │/);
    const row = bar.closest('[role="alert"]') as HTMLElement;
    expect(within(row).queryByRole('button', { name: '重试' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '重启后台服务' }));
    const dialog = await screen.findByRole('dialog', { name: '重启后台服务？' });
    expect(restart).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '重启后台服务' }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith('agentd'));
  });

  it('行为决策 whose state read fails still draws the state log and the decisions it read, under the error bar', async () => {
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request: async (m, p, b) => (m === 'GET' && p === '/character/state' ? { status: 500, body: null } : fake.agentd.request(m, p, b)) } };
    mount(DiagPage, '&tab=behavior');
    await screen.findByText(/读取角色状态失败/);
    const chart = await screen.findByRole('img', { name: /精力和心情曲线/ });
    expect(document.querySelector('[data-stub="Skel"][data-shape="chart"]')).toBeNull();
    expect(chart.querySelectorAll('rect[data-at]').length).toBeGreaterThan(0);
    expect(chart.querySelectorAll('path').length).toBeGreaterThan(0);
  });

  it('行为决策 whose state re-read fails keeps showing the state it read before, under the error bar', async () => {
    let fail = false;
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request: async (m, p, b) => (fail && m === 'GET' && p === '/character/state' ? { status: 500, body: null } : fake.agentd.request(m, p, b)) } };
    const client = createQueryClient();
    mount(DiagPage, '&tab=behavior', client);
    const plate = () => document.querySelector('[data-stub="ReadoutPlate"]')?.textContent ?? '';
    await waitFor(() => expect(plate()).toMatch(/精力\D*\d\.\d/));
    const before = plate();
    fail = true;
    await client.invalidateQueries({ queryKey: ['character', 'state'] });
    await screen.findByText(/读取角色状态失败/);
    expect(plate()).toBe(before);
  });

  it('a /diag/state that agentd answers with an error says it could not read its state, not that agentd is gone', async () => {
    install('/diag/state');
    mount(DiagPage, '');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="agentd"]') ?? Promise.reject(new Error('no agentd row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取后台状态'));
    expect(row.textContent).not.toContain('无响应');
    expect(screen.queryByRole('tab', { name: /后台服务没有响应/ })).toBeNull();
  });

  it('a /diag/state re-read that agentd answers with an error says the state shown is from the last read, and the lamp is not live', async () => {
    let fail = false;
    const fake = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request: async (m, p, b) => (fail && m === 'GET' && p === '/diag/state' ? { status: 500, body: null } : fake.agentd.request(m, p, b)) } };
    const client = createQueryClient();
    mount(DiagPage, '', client);
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="agentd"]') ?? Promise.reject(new Error('no agentd row')));
    const lamp = () => screen.getAllByRole('status').find((s) => /实时|截至|已断开/.test(s.textContent ?? ''))?.textContent ?? '';
    await waitFor(() => expect(lamp()).toContain('实时'));
    fail = true;
    await client.invalidateQueries({ queryKey: ['diag', 'state'] });
    await waitFor(() => expect(row.textContent).toMatch(/无法读取后台状态.*\d{2}:\d{2}/));
    expect(row.textContent).not.toContain('无响应');
    expect(lamp()).not.toContain('实时');
    expect(lamp()).toMatch(/截至 \d{2}:\d{2}/);
  });

  it('a failed /capabilities does not call the kernel ready', async () => {
    install('/capabilities');
    mount(DiagPage, '');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="runtime"]') ?? Promise.reject(new Error('no runtime row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取 AI 引擎状态'));
    expect(row.textContent).not.toContain('就绪');
  });
});
