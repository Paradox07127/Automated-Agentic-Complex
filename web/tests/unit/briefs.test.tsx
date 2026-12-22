import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { ObservationBriefsResponse } from '../../src/bridge/agentd-routes.generated';
import { createFakeBridge } from '../../src/bridge/fake';
import type { StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { routes as observeRoutes } from '../../src/mock/observe';
import { NOW } from '../../src/mock/fixtures';
import { demoNative } from '../../src/mock/settings';
import type { MockRoute } from '../../src/mock/types';
import { BriefHealth } from '../../src/pages/observe/BriefHealth';
import { BriefsSec } from '../../src/pages/observe/BriefsSec';
import { FeatureList } from '../../src/pages/features/List';
import { setRunningPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, InFeatures, SettingsHost } from './settingsHarness';

// Every plug-in on, so each group shows all its rows.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

function install(routes: MockRoute[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const bridge = createFakeBridge({ surface: 'main', still: true, routes });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  return vi.spyOn(bridge.agentd, 'request');
}

type Spy = ReturnType<typeof install>;
const sent = (spy: Spy, method: string, path: string) => spy.mock.calls.filter(([m, p]) => m === method && p === path);

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function mountObserve() {
  const root = createRootRoute({
    component: () => (
      <>
        <BriefsSec no="01" />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('settings › 观察 › 每日简报', () => {
  it('shows the daily and weekly switches from GET settings and posts only the changed key', async () => {
    const spy = install();
    const native = await demoNative(null);
    render(
      <InFeatures>
        <SettingsHost native={native} recheckPerms={async () => 'denied'}>
          <FeatureList />
          <FeatureRows />
        </SettingsHost>
      </InFeatures>,
    );
    // The 每日简报 band is the daily report's switch: no row of its own.
    const weekly = await screen.findByRole('switch', { name: '启用每周简报' });
    expect(document.getElementById('set-brief_daily')).toBeNull();
    expect(weekly.getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(weekly));
    await waitFor(() => expect(sent(spy, 'POST', '/observation/briefs/settings')).toEqual([['POST', '/observation/briefs/settings', { weekly: false }, undefined]]));
    await waitFor(() => expect(screen.getByRole('switch', { name: '启用每周简报' }).getAttribute('aria-checked')).toBe('false'));
  });

  /** agentd holding the daily report off, as an earlier version could save it. */
  const dailyOff: MockRoute[] = [{ method: 'GET', path: '/observation/briefs/settings', handler: () => ({ status: 200, body: { enabled: true, daily: false, weekly: true, minute: 540, timezone: null } }) }];

  it('writes nothing when it reads the daily report off', async () => {
    const spy = install(dailyOff);
    const native = await demoNative(null);
    render(
      <InFeatures>
        <SettingsHost native={native} recheckPerms={async () => 'denied'}>
          <FeatureList />
          <FeatureRows />
        </SettingsHost>
      </InFeatures>,
    );
    await screen.findByRole('switch', { name: '启用每周简报' });
    expect(sent(spy, 'POST', '/observation/briefs/settings')).toEqual([]);
  });

  it('turning 每日简报 on before agentd runs it writes the daily report on once the settings read', async () => {
    pluginsReset();
    let up = () => {};
    const backend = new Promise<void>((r) => (up = r));
    const spy = install([{ ...dailyOff[0]!, handler: async (req) => (await backend, dailyOff[0]!.handler(req)) }]);
    const base = await demoNative(null);
    const native = { ...base, saved: { ...base.saved, 'plugins.daily_brief': false } };
    render(
      <InFeatures>
        <SettingsHost native={native} recheckPerms={async () => 'denied'}>
          <FeatureList />
          <FeatureRows />
        </SettingsHost>
      </InFeatures>,
    );
    await act(async () => fireEvent.click(await screen.findByRole('switch', { name: '每日简报' })));
    expect(sent(spy, 'POST', '/observation/briefs/settings')).toEqual([]);
    // The backend comes up running the plug-in and answers the read.
    await act(async () => up());
    await waitFor(() => expect(sent(spy, 'POST', '/observation/briefs/settings')).toEqual([['POST', '/observation/briefs/settings', { daily: true }, undefined]]));
  });

  it('says so when that write fails', async () => {
    install([...dailyOff, { method: 'POST', path: '/observation/briefs/settings', handler: () => ({ status: 503, body: { error: 'unavailable' } }) }]);
    const base = await demoNative(null);
    const native = { ...base, saved: { ...base.saved, 'plugins.daily_brief': false } };
    render(
      <InFeatures>
        <SettingsHost native={native} recheckPerms={async () => 'denied'}>
          <FeatureList />
          <FeatureRows />
        </SettingsHost>
      </InFeatures>,
    );
    await screen.findByRole('switch', { name: '启用每周简报' });
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: '每日简报' })));
    await waitFor(() => expect(screen.getByTestId('toast').textContent).toMatch(/^未能保存「每日简报」/));
  });
});

describe('简报 section', () => {
  it('「不再显示」 sends DELETE and drops the brief from the list', async () => {
    const spy = install();
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    const rows = await within(sec).findAllByRole('button', { name: /^(日报|周报) │ / });
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[1]!);
    const sheet = await screen.findByRole('dialog', { name: '简报' });
    await act(async () => fireEvent.click(await within(sheet).findByRole('button', { name: '不再显示' })));
    await waitFor(() => expect(sent(spy, 'DELETE', '/observation/briefs/brief-7b1d1f6f52c64a8f9e0d3c2b1a090807')).toHaveLength(1));
    await waitFor(() => expect(within(sec).getAllByRole('button', { name: /^(日报|周报) │ / })).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: '简报' })).toBeNull();
  });

  it('drops the open brief text when agentd invalidates it and closes the sheet once it is no longer listed', async () => {
    const open = 'brief-060021117a99a52a5f7164e80ab20970';
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const one = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs/:id')!;
    let invalid = false;
    let unlisted = false;
    install([
      {
        method: 'GET',
        path: '/observation/briefs',
        handler: (req) => {
          const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
          return unlisted ? { ...r, body: { ...r.body, reports: r.body.reports.filter((x) => x.id !== open) } } : r;
        },
      },
      { method: 'GET', path: '/observation/briefs/:id', handler: (req) => (invalid ? { status: 200, body: { id: open, state: 'invalidated' } } : one.handler(req)) },
    ]);
    const subs: Array<(e: StreamEvent) => void> = [];
    vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((on) => {
      subs.push(on);
      return () => {};
    });
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    fireEvent.click((await within(sec).findAllByRole('button', { name: /^(日报|周报) │ / }))[0]!);
    const sheet = await screen.findByRole('dialog', { name: '简报' });
    expect(await within(sheet).findByText('在改预算报告')).toBeTruthy();
    // agentd names a timeline summary `timeline_summary:<segment>`.
    expect(within(sheet).getAllByText('任务片段').length).toBeGreaterThan(0);
    const invalidated: StreamEvent = { event: 'observation_brief', id: null, data: JSON.stringify({ id: open, state: 'invalidated' }) };
    invalid = true;
    act(() => subs.forEach((on) => on(invalidated)));
    await waitFor(() => expect(screen.queryByText('在改预算报告')).toBeNull());
    expect(screen.getByRole('dialog', { name: '简报' }).textContent).toContain('已作废：引用的记录或授权已变化');
    unlisted = true;
    act(() => subs.forEach((on) => on(invalidated)));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '简报' })).toBeNull());
  });

  it('lists 立即生成\'s report as being written, then says when there was nothing to write it from', async () => {
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const id = 'brief-9d8c7b6a5f4e3d2c1b0a998877665544';
    let state: string | null = null;
    install([
      {
        method: 'GET',
        path: '/observation/briefs',
        handler: (req) => {
          const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
          if (!state) return r;
          const a = { id, state, period: 'daily', date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 0, attempts: 1, error_code: null, validation_path: null, retry_at: null, automatic_retry: false, can_retry: false };
          return { ...r, body: { ...r.body, reports: [], attempts: [a] } };
        },
      },
      { method: 'POST', path: '/observation/briefs', handler: () => ((state = 'running'), { status: 202, body: { id, state: 'scheduled' } }) },
    ]);
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    await within(sec).findAllByRole('button', { name: /^(日报|周报) │ / });
    await act(async () => fireEvent.click(within(sec).getByRole('button', { name: '立即生成' })));
    const row = await within(sec).findByRole('button', { name: /^日报 │ 10月29日/ });
    expect(row.textContent).toContain('生成中');
    state = 'empty';
    await waitFor(() => expect(document.body.textContent).toContain('前一天没有记下可写的内容。请保持 AI 对话开着、不要暂停记录记忆，或开启屏幕感知；今天记下的内容会在明天 09:00 写成日报'), { timeout: 5000 });
    expect(within(sec).queryByRole('button', { name: /^日报 │ 10月29日/ })).toBeNull();
  });

  it('asks to turn 屏幕感知 on in its empty text only while it is off', async () => {
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const none: MockRoute = {
      method: 'GET',
      path: '/observation/briefs',
      handler: (req) => {
        const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
        return { ...r, body: { ...r.body, reports: [], attempts: [] } };
      },
    };
    install([none]);
    mountObserve();
    const on = await screen.findByRole('region', { name: '简报' });
    await waitFor(() => expect(on.textContent).toContain('尚无观察日报'));
    expect(on.textContent).toContain('每日 09:00 起将基于前一日的记录自动生成');
    expect(on.textContent).not.toContain('开启「屏幕感知」后');
    cleanup();
    setRunningPlugins(['daily_brief']);
    mountObserve();
    const off = await screen.findByRole('region', { name: '简报' });
    await waitFor(() => expect(off.textContent).toContain('开启「屏幕感知」后'));
  });

  it.each(['failed', 'empty'])('watches the attempt 立即生成 starts, not the earlier %s one agentd keeps under the same id', async (earlier) => {
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const id = 'brief-9d8c7b6a5f4e3d2c1b0a998877665544';
    // agentd answers 立即生成 before its worker writes the new attempt over the earlier one.
    let a = { id, state: earlier, period: 'daily', date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 1000, attempts: 1, error_code: null, validation_path: null, retry_at: null, automatic_retry: false, can_retry: false };
    const spy = install([
      {
        method: 'GET',
        path: '/observation/briefs',
        handler: (req) => {
          const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
          return { ...r, body: { ...r.body, reports: [], attempts: [a] } };
        },
      },
      { method: 'POST', path: '/observation/briefs', handler: () => ({ status: 202, body: { id, state: 'scheduled' } }) },
    ]);
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    await waitFor(() => expect(sent(spy, 'GET', '/observation/briefs')).toHaveLength(1));
    await act(async () => fireEvent.click(within(sec).getByRole('button', { name: '立即生成' })));
    await waitFor(() => expect(sent(spy, 'GET', '/observation/briefs').length).toBeGreaterThanOrEqual(2));
    await act(async () => {});
    // Toasts of earlier tests stay queued: the newest one is this click's.
    const last = () => document.querySelector('[aria-live="polite"]')?.lastElementChild?.textContent;
    expect(last()).toContain('已开始生成前一日的日报');
    a = { ...a, state: 'running', updated_at: 1010, attempts: 2 };
    const row = await within(sec).findByRole('button', { name: /^日报 │ 10月29日/ }, { timeout: 5000 });
    expect(row.textContent).toContain('生成中');
    a = { ...a, state: 'empty' };
    await waitFor(() => expect(last()).toContain('前一天没有记下可写的内容'), { timeout: 5000 });
    expect(within(sec).queryByRole('button', { name: /^日报 │ 10月29日/ })).toBeNull();
  }, 15_000);
});

describe('简报生成状态', () => {
  const attempt = (id: string, period: string, state: string, more: Partial<ObservationBriefsResponse['attempts'][number]> = {}): ObservationBriefsResponse['attempts'][number] => ({
    id, state, period, date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 0, attempts: 2,
    error_code: state === 'failed' ? 'timeout' : null, validation_path: null, retry_at: null, automatic_retry: false, can_retry: state === 'failed', ...more,
  });

  it('shows only a failed production, as an error bar with its retry', () => {
    render(<BriefHealth attempts={[attempt('a1', 'daily', 'completed'), attempt('a2', 'weekly', 'failed')]} onRetry={async () => {}} />);
    const bars = screen.getAllByRole('alert');
    expect(bars).toHaveLength(1);
    expect(bars[0]!.textContent).toContain('周报 10月29日起一周 │ 生成失败 │ 已尝试 2 次 │ 生成超时');
    expect(within(bars[0]!).getByRole('button', { name: '重新生成本期' })).toBeTruthy();
  });

  it('says a daily had no records to write from, with nothing to retry', () => {
    render(<BriefHealth attempts={[attempt('a1', 'daily', 'empty'), attempt('a2', 'weekly', 'completed')]} onRetry={async () => {}} />);
    const bars = screen.getAllByRole('alert');
    expect(bars).toHaveLength(1);
    expect(bars[0]!.textContent).toContain('日报 10月29日 │ 这一天没有可用的记录，没有生成简报');
    expect(within(bars[0]!).queryByRole('button')).toBeNull();
  });

  it('shows a withdrawn or cancelled report with its retry, saying why', () => {
    render(<BriefHealth attempts={[attempt('a1', 'daily', 'invalidated', { can_retry: true }), attempt('a2', 'weekly', 'cancelled', { can_retry: true })]} onRetry={async () => {}} />);
    const bars = screen.getAllByRole('alert');
    expect(bars.map((b) => b.textContent)).toEqual([expect.stringContaining('日报 10月29日 │ 已作废：引用的记录或授权已变化'), expect.stringContaining('周报 10月29日起一周 │ 已取消')]);
    expect(bars.map((b) => within(b).queryByRole('button', { name: '重新生成本期' }) != null)).toEqual([true, true]);
  });

  it('gives an error it does not know as an unknown cause', () => {
    render(<BriefHealth attempts={[attempt('a1', 'daily', 'failed', { error_code: 'brand_new_code' })]} onRetry={async () => {}} />);
    const bar = screen.getByRole('alert');
    expect(bar.textContent).toContain('原因未知');
    expect(bar.textContent).not.toContain('后台');
  });

  it('offers to copy the diagnostics beside an unknown cause only', async () => {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    window.agenticComplex = bridge;
    const action = vi.spyOn(bridge.app, 'action').mockResolvedValue(undefined as never);
    render(<BriefHealth attempts={[attempt('a1', 'daily', 'failed', { error_code: 'brand_new_code' }), attempt('a2', 'weekly', 'failed')]} onRetry={async () => {}} />);
    const [unknown, known] = screen.getAllByRole('alert');
    expect(within(known!).queryByRole('button', { name: '复制诊断信息' })).toBeNull();
    fireEvent.click(within(unknown!).getByRole('button', { name: '复制诊断信息' }));
    await waitFor(() => expect(action).toHaveBeenCalledWith('copy_diagnostics'));
  });
});
