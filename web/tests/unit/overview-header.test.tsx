// 每日简报's header: the top bar says 已连接, so the page's own pip speaks only while reading or after a failed refresh.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import memorySessions from '../../../protocol/C6-agentd-api/fixtures/memory-sessions.json';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey } from '../../src/domain';
import { clock } from '../../src/pages/overview/load';
import { OverviewPage } from '../../src/pages/overview/Page';
import { shift } from '../../src/pages/overview/stats';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsReset();
  pluginsOn('daily_brief');
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

function mount(search: string) {
  const root = createRootRoute({ component: OverviewPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

/** agentd keeps 7 days of history and answers every day's /memory/sessions with the fixture's sessions; returns the paths read. */
function keptSevenDays() {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  const paths: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    paths.push(path);
    if (path.startsWith('/memory/sessions')) return { status: 200, body: { day: memorySessions.day, sessions: memorySessions.sessions } } as never;
    const r = await real(method, path, body);
    if (path.startsWith('/character/runtime')) (r.body as { history_retention: string }).history_retention = '7d';
    return r as never;
  });
  return paths;
}

describe('每日简报 pip', () => {

  it('says 读取中 while reading and 刷新失败 after a failed refresh', async () => {
    mount('&state=loading');
    expect(await screen.findByText('读取中')).toBeTruthy();
    cleanup();
    mount('&state=error');
    expect(await screen.findByText('刷新失败', undefined, { timeout: 3000 })).toBeTruthy();
  });
});

describe('a linked session summary', () => {
  const id = memorySessions.sessions[0]!.id;

  it('opens on its day past the retention; closing it drops sum from the address and the date returns inside the retention', async () => {
    pluginsOn();
    keptSevenDays();
    const today = dayKey(clock());
    const old = shift(today, -20);
    const router = mount(`&date=${old}&sum=${id}`);
    const sheet = await screen.findByRole('dialog', undefined, { timeout: 3000 });
    expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(old);
    fireEvent.click(within(sheet).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.searchStr).has('sum')).toBe(false));
    await waitFor(() => expect(document.querySelector('[data-date]')?.getAttribute('data-date')).toBe(today));
  });

  it('asks the fake bridge for the demo the page shows', async () => {
    pluginsOn();
    const paths = keptSevenDays();
    mount(`&demo=x&sum=${id}`);
    await waitFor(() => expect(paths.some((p) => p.startsWith('/memory/sessions'))).toBe(true), { timeout: 3000 });
    expect(paths.filter((p) => p.startsWith('/memory/sessions'))).toEqual([`/memory/sessions?day=${dayKey(clock())}&demo=x`]);
  });
});
