// A failed read on 诊断 and 记忆 › 管线 says it could not read, not that there is nothing; the pipeline re-reads on memory events.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';
import { MemoryPage } from '../../src/pages/memory/Page';
import { pluginsOn, pluginsReset } from './plugins';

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
  it('a failed decision read on 行为决策 is an error bar, not 今天尚无行为决策', async () => {
    install('/trace/decisions?kind=behavior.ticked');
    mount(DiagPage, '&tab=behavior');
    const bar = await screen.findByRole('alert');
    expect(within(bar).getByRole('button', { name: '重试' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('今天尚无行为决策');
  });

  it('行为决策 with agentd gone offers 重启后台服务, which asks first and restarts only on yes', async () => {
    const bridge = install();
    vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('offline');
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue(undefined as never);
    mount(DiagPage, '&tab=behavior');
    const bar = await screen.findByText(/后台服务已断开 │/);
    const row = bar.closest('[role="alert"]') as HTMLElement;
    expect(within(row).queryByRole('button', { name: '重试' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '重启后台服务' }));
    const dialog = await screen.findByRole('dialog', { name: '重启后台服务？' });
    expect(restart).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '重启后台服务' }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith('agentd'));
  });

  it('a failed /diag/state does not say 今日尚无模型调用', async () => {
    install('/diag/state');
    mount(DiagPage, '&tab=flow');
    const usage = await screen.findByRole('region', { name: '模型调用' });
    await waitFor(() => expect(usage.textContent).toContain('读取失败'));
    expect(usage.textContent).not.toContain('今日尚无模型调用');
  });

  it('a failed /trace/turns does not make the 轮次管道 row idle with no turns', async () => {
    // Without the hour's decisions there is no approval to report either: the row would fall to 空闲.
    install('/trace/turns?', '/trace/decisions?since');
    mount(DiagPage, '');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="flow"]') ?? Promise.reject(new Error('no flow row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取轮次'));
    expect(row.textContent).not.toContain('近 1 小时无对话轮次');
  });

  it('a failed /capabilities does not call the kernel ready', async () => {
    install('/capabilities');
    mount(DiagPage, '');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="runtime"]') ?? Promise.reject(new Error('no runtime row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取内核状态'));
    expect(row.textContent).not.toContain('就绪');
  });
});

describe('pipeline refresh', () => {
  beforeEach(() => pluginsOn());
  afterEach(() => pluginsReset());

  it('a memory `extracted` event marks the pipeline reads stale', async () => {
    const bridge = install('/nothing');
    let emit: ((e: StreamEvent) => void) | null = null;
    vi.spyOn(bridge.feed, 'subscribe').mockImplementation((on) => {
      emit = on;
      return () => {};
    });
    const client = createQueryClient();
    client.setQueryData(['pipeline', 'runs'], []);
    mount(MemoryPage, '&view=about', client);
    await waitFor(() => expect(emit).not.toBeNull());
    expect(client.getQueryState(['pipeline', 'runs'])?.isInvalidated).toBe(false);
    act(() => emit?.({ event: 'memory', id: 'm-1', data: JSON.stringify({ action: 'extracted' }) }));
    expect(client.getQueryState(['pipeline', 'runs'])?.isInvalidated).toBe(true);
  });
});
