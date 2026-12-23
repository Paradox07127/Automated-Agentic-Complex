import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

function mount(component: RouteComponent, search = '') {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { client };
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

  it('resets the character the question named, not one switched to while it was open', async () => {
    const bridge = install();
    const real = bridge.agentd.request.bind(bridge.agentd);
    let now = {};
    const request = vi.spyOn(bridge.agentd, 'request').mockImplementation((async (method: 'GET', path: string, body: unknown) => {
      const r = await real(method, path, body);
      return method === 'GET' && path === '/character/state' ? { ...r, body: { ...(r.body as object), ...now } } : r;
    }) as typeof bridge.agentd.request);
    const { client } = behavior();
    await screen.findByText('低落');
    const { character_id } = (await real<{ character_id: string }>('GET', '/character/state')).body!;
    await click(screen.getByRole('button', { name: '重置状态…' }));
    now = { character_id: 'another' };
    await act(() => client.invalidateQueries({ queryKey: ['character', 'state'] }));
    await click(within(screen.getByRole('dialog', { name: '重置角色状态？' })).getByRole('button', { name: '重置' }));
    expect(request.mock.calls.filter(([m]) => m === 'DELETE').map((c) => c[2])).toEqual([{ character_id }]);
  });
});
