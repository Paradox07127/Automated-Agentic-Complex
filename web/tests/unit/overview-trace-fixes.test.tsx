// 每日简报 and 对话轮次: a control whose plug-in is off is disabled and sends nothing; a section whose read is pending or failed says so.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { OverviewPage } from '../../src/pages/overview/Page';
import { stubMatchMedia } from './mediaStub';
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

describe('对话轮次 with 派发任务与定时任务 off', () => {
  it('picking a turn does not read /agent/runs/:id/items', async () => {
    pluginsOn(...PLUGINS.filter((p) => p.id !== 'personal_agent').map((p) => p.id));
    stubMatchMedia();
    const request = vi.spyOn(getBridge().agentd, 'request');
    mount(DiagPage, '&tab=turns');
    const list = await screen.findByRole('listbox', { name: '近 24 小时的轮次' });
    fireEvent.click((await within(list).findAllByRole('option'))[0]!);
    await screen.findByRole('region', { name: '本轮详情' });
    await waitFor(() => expect(request.mock.calls.some(([, path]) => path.startsWith('/trace/turns/'))).toBe(true));
    expect(request.mock.calls.filter(([, path]) => /^\/agent\/runs\/[^/]+\/items/.test(path))).toEqual([]);
  });
});
