// 每日简报 and 对话轮次: a control whose plug-in is off is disabled and sends nothing; a section whose read is pending or failed says so.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { OverviewPage } from '../../src/pages/overview/Page';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsReset();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pluginsReset();
  sessionStorage.clear();
  localStorage.clear();
});

function mount(page: RouteComponent, search: string) {
  const root = createRootRoute({ component: page });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}
describe('每日简报 when the snapshot cannot be read', () => {
  it('says tasks and requests could not be read instead of nothing recorded, and offers to read again', async () => {
    pluginsOn();
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (path.startsWith('/agent/snapshot')) return { status: 500, body: { error: 'internal' } } as never;
      if (path === '/conversations') return { status: 200, body: { conversations: [], busy: null } } as never;
      const r = (await real(method, path, body)) as { status: number; body: BriefDay };
      if (path.startsWith('/brief/day')) {
        const d = r.body;
        return { ...r, body: { ...d, errors: [], reminders: [], her: { ...d.her, lines: [] }, focus: { ...d.focus, quiet: [] } } } as never;
      }
      return r as never;
    });
    mount(OverviewPage, '');
    expect(await screen.findByText('未能读取任务与待处理请求，部分事件可能未显示。', undefined, { timeout: 3000 })).toBeTruthy();
    const events = screen.getByRole('region', { name: '这一天发生的事' });
    expect(within(events).queryByText('今日尚无事件记录。')).toBeNull();
    expect(within(events).getByRole('button', { name: '重新读取' })).toBeTruthy();
  });
});
