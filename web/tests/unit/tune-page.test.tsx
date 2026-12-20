import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function mount(component: RouteComponent, search = '') {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function install() {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  return bridge;
}

const behavior = (search = '') => mount(DiagPage, `&tab=behavior${search}`);
const click = (el: Element) => act(async () => void fireEvent.click(el));

describe(' 诊断 · 行为决策', () => {
  it('重置状态… asks first, then sends DELETE /character/state', async () => {
    const bridge = install();
    const request = vi.spyOn(bridge.agentd, 'request');
    behavior();
    await screen.findByText('低落');
    await click(screen.getByRole('button', { name: '重置状态…' }));
    const dialog = screen.getByRole('dialog', { name: '重置角色状态？' });
    expect(dialog.textContent).toMatch(/变化原因：\d+ 条/);
    await click(within(dialog).getByRole('button', { name: '重置' }));
    await waitFor(() => expect(request.mock.calls.some(([m, p]) => m === 'DELETE' && p === '/character/state')).toBe(true));
    await waitFor(() => expect(screen.getByRole('region', { name: '角色当前状态' }).textContent).toContain('平稳'));
  });

  it('without a state the reset is off and the chart says why', async () => {
    window.location.hash = '#/diag?tab=behavior&demo=state-none';
    behavior('&demo=state-none');
    expect(await screen.findByText(/状态尚未开始记录/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '重置状态…' }).getAttribute('aria-disabled')).toBe('true');
  });
});
