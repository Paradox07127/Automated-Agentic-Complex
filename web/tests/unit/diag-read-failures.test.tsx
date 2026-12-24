// A failed read on 诊断 says it could not read, not that there is nothing.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { PageReads } from '../../src/features/fix';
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

function mount(search: string, client: QueryClient = createQueryClient()) {
  const root = createRootRoute({ component: () => <PageReads page="diag"><DiagPage /></PageReads> });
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
  it('the week\'s counts that could not be read are told in the page\'s bar, whose 重试 reads them', async () => {
    const bridge = install('/proactive/stats');
    mount('');
    const bar = (await screen.findByText(/^读取近 7 天的统计失败/)).closest('[role="alert"]') as HTMLElement;
    const again = vi.spyOn(bridge.agentd, 'request');
    fireEvent.click(within(bar).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(again.mock.calls.some(([, path]) => path.startsWith('/proactive/stats'))).toBe(true));
  });

  it('a gone agentd offers 重启后台服务, which asks first and restarts only on yes', async () => {
    const bridge = install();
    const snap = await bridge.app.runtime();
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb({ ...snap, agentd_connection: 'offline' }), () => {}));
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue(undefined as never);
    mount('');
    const bar = await screen.findByText('后台服务正在恢复');
    const row = bar.closest('[role="status"]') as HTMLElement;
    expect(within(row).queryByRole('button', { name: '重试' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '重启后台服务' }));
    const dialog = await screen.findByRole('dialog', { name: '重启后台服务？' });
    expect(restart).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '重启后台服务' }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith('agentd'));
  });

  it('a /diag/state that agentd answers with an error says it could not read its state, not that agentd is gone', async () => {
    install('/diag/state');
    mount('');
    const row = await waitFor(() => document.querySelector<HTMLElement>('[data-row="agentd"]') ?? Promise.reject(new Error('no agentd row')));
    await waitFor(() => expect(row.textContent).toContain('无法读取后台状态'));
    expect(row.textContent).not.toContain('无响应');
    expect(screen.queryByText('后台服务正在恢复')).toBeNull();
  });
});
