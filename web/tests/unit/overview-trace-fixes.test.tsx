// 每日简报 and 对话轮次: a control whose plug-in is off is disabled and sends nothing; a section whose read is pending or failed says so.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';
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

describe('每日简报 免打扰', () => {
  it('暂停观察 1 小时 is disabled with its reason while 屏幕感知 is off', async () => {
    pluginsOn('daily_brief');
    mount(OverviewPage, '');
    fireEvent.click(await screen.findByRole('button', { name: '免打扰' }));
    const item = screen.getByRole('menuitem', { name: /^暂停观察 1 小时/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('屏幕感知');
  });
});

describe('每日简报 提醒', () => {
  it('a failed /agent/snapshot read shows as a failure, not as no reminders', async () => {
    pluginsOn('daily_brief');
    mount(OverviewPage, '&demo=fail');
    const panel = await screen.findByRole('region', { name: '提醒' }, { timeout: 3000 });
    await waitFor(() => expect(within(panel).getByRole('alert')).toBeTruthy());
    expect(panel.textContent).not.toContain('今日无提醒事项');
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
