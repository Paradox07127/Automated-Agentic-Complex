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
  it('the week\'s counts that could not be read keep saying so, with 重试 there, while they are read again', async () => {
    const bridge = install('/proactive/stats');
    mount(DiagPage, '&tab=state');
    const week = await screen.findByText('LAST 7 DAYS');
    const retry = within(week.nextElementSibling as HTMLElement).getByRole('button', { name: '重试' });
    const again = vi.spyOn(bridge.agentd, 'request').mockReturnValue(new Promise(() => {}));
    fireEvent.click(retry);
    await waitFor(() => expect(again).toHaveBeenCalled());
    expect(retry.isConnected).toBe(true);
  });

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

  it('a /diag/state that agentd answers with an error says it could not read its state, not that agentd is gone', async () => {
    install('/diag/state');
    mount(DiagPage, '');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="agentd"]') ?? Promise.reject(new Error('no agentd row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取后台状态'));
    expect(row.textContent).not.toContain('无响应');
    expect(screen.queryByRole('tab', { name: /后台服务没有响应/ })).toBeNull();
  });
});
