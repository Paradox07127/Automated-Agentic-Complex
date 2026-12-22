// 每日简报 and 对话轮次: a control whose plug-in is off is disabled and sends nothing; a section whose read is pending or failed says so.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { dayKey } from '../../src/domain';
import type { BriefDay } from '../../src/pages/overview/briefDay';
import { clock } from '../../src/pages/overview/load';
import type { DayConv } from '../../src/pages/overview/loadBrief';
import { OverviewPage } from '../../src/pages/overview/Page';
import { dayStart, shift } from '../../src/pages/overview/stats';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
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

function mount(page: RouteComponent, search: string, client = createQueryClient()) {
  const root = createRootRoute({ component: page });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      <ToastHost />
    </QueryClientProvider>,
  );
}

/** agentd's replies, with the ones `over` answers itself replaced. */
function serve(over: (path: string) => Promise<unknown> | unknown) {
  const bridge = getBridge();
  const real = bridge.agentd.request.bind(bridge.agentd);
  return vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => (((await over(path)) ?? (await real(method, path, body))) as never));
}

const failed = { status: 500, body: { error: 'internal' } };
const head = () => document.querySelector('[data-date]')!.parentElement!.parentElement!;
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

  it('marks the header as failed, not as reading, in 日 and in 7 天', async () => {
    pluginsOn();
    for (const search of ['', '&range=7']) {
      serve((p) => (p.startsWith('/agent/snapshot') ? failed : null));
      mount(OverviewPage, search);
      await waitFor(() => expect(within(head()).queryByText('刷新失败')).not.toBeNull(), { timeout: 3000 });
      expect(within(head()).queryByText('读取中')).toBeNull();
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it('reread says 已刷新 only when every read came back', async () => {
    pluginsOn();
    let snapshotUp = false;
    let dayFails = 0;
    let open: () => void = () => {};
    const held = new Promise<void>((r) => (open = r));
    serve(async (p) => {
      if (p.startsWith('/agent/snapshot')) return snapshotUp ? held.then(() => null) : failed;
      if (!snapshotUp || !p.startsWith('/brief/day')) return null;
      dayFails += 1;
      return failed;
    });
    mount(OverviewPage, '');
    const events = await screen.findByRole('region', { name: '这一天发生的事' }, { timeout: 3000 });
    const again = await within(events).findByRole('button', { name: '重新读取' }, { timeout: 3000 });
    snapshotUp = true;
    fireEvent.click(again);
    await act(async () => open());
    await waitFor(() => expect(dayFails).toBeGreaterThan(0), { timeout: 3000 });
    await act(async () => new Promise((r) => setTimeout(r, 200)));
    expect(screen.queryByText('已刷新数据')).toBeNull();
  });
});

describe('每日简报 when the conversations cannot be read', () => {
  it('says so in 这一天发生的事 and offers to read again', async () => {
    pluginsOn();
    serve((p) => (p === '/conversations' ? failed : null));
    mount(OverviewPage, '');
    const events = await screen.findByRole('region', { name: '这一天发生的事' }, { timeout: 3000 });
    expect(await within(events).findByText('未能读取对话记录，这一天的对话可能未显示。', undefined, { timeout: 3000 })).toBeTruthy();
    expect(within(events).getByRole('button', { name: '重新读取' })).toBeTruthy();
  });

  it('draws no cached conversation once 对话 is off', async () => {
    setPlugins(Object.fromEntries(PLUGINS.map((p) => [pluginKey(p.id), p.id !== 'light_ai' && p.id !== 'harness_bridge'])));
    const today = dayKey(clock());
    for (const date of [today, shift(today, -1)]) {
      const t0 = new Date(dayStart(date)).setHours(12);
      const conv: DayConv = { id: 'conv-old', title: '缓存里的对话', busy: false, updated_at: t0, turn_count: 1, turns: [{ t0, t1: t0 + 30_000 }], last: null };
      const client = createQueryClient();
      client.setQueryData(['overview', null, 'brief'], { episodes: [], convs: [conv] });
      client.setQueryData(['overview', null, 'convs', date], [conv]);
      mount(OverviewPage, `&date=${date}`, client);
      const events = await screen.findByRole('region', { name: '这一天发生的事' }, { timeout: 3000 });
      expect(within(events).queryByText('缓存里的对话')).toBeNull();
      cleanup();
    }
  });
});

describe('每日简报 restarting the background service', () => {
  it('restarts once, says why a reread found it still down, and says when it is back', async () => {
    pluginsOn();
    const bridge = getBridge();
    const conn = vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('offline');
    const restart = vi.spyOn(bridge.supervisor, 'restart').mockResolvedValue(undefined as never);
    mount(OverviewPage, '');
    const btn = await screen.findByRole('button', { name: '重启后台服务' }, { timeout: 3000 });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(restart).toHaveBeenCalledTimes(1);
    const again = screen.getAllByRole('button', { name: '重新读取' })[0]!;
    fireEvent.click(again);
    expect(again.getAttribute('aria-busy')).toBe('true');
    expect(await screen.findByText(/^未能刷新：后台服务未响应/)).toBeTruthy();
    conn.mockResolvedValue('connected');
    fireEvent.click(screen.getAllByRole('button', { name: '重新读取' })[0]!);
    expect(await screen.findByText('后台服务已恢复', undefined, { timeout: 3000 })).toBeTruthy();
  });
});
