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
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';
import { FeatureRows, InFeatures, SettingsHost } from './settingsHarness';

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

  /** agentd keeps one row per day under this id: here an earlier attempt that failed. */
  const id = 'brief-9d8c7b6a5f4e3d2c1b0a998877665544';
  async function askForOne(answer: string) {
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const attempt = { id, state: 'failed', period: 'daily', date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 1000, attempts: 1, error_code: null, validation_path: null, retry_at: null, automatic_retry: false, can_retry: false };
    const spy = install([
      {
        method: 'GET',
        path: '/observation/briefs',
        handler: (req) => {
          const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
          return { ...r, body: { ...r.body, reports: [], attempts: [{ ...attempt }] } };
        },
      },
      { method: 'POST', path: '/observation/briefs', handler: () => ({ status: 202, body: { id, state: answer } }) },
    ]);
    const subs: Array<[(e: StreamEvent) => void, () => void]> = [];
    vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((on, onReload) => (subs.push([on, onReload!]), () => {}));
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    await waitFor(() => expect(sent(spy, 'GET', '/observation/briefs')).toHaveLength(1));
    await act(async () => fireEvent.click(within(sec).getByRole('button', { name: '立即生成' })));
    await act(async () => {});
    return {
      say: (state: string) => act(async () => ((attempt.state = state), subs.forEach(([on]) => on({ event: 'observation_brief', id: null, data: JSON.stringify({ id, state }) })))),
      reconnect: (state: string) => act(async () => ((attempt.state = state), subs.forEach(([, again]) => again()))),
      // Toasts of earlier tests stay queued: the newest one is this click's.
      last: () => document.querySelector('[aria-live="polite"]')?.lastElementChild?.textContent,
      writing: () => within(sec).queryByRole('button', { name: /^日报 │ 10月29日/ })?.textContent ?? '',
    };
  }

  it.each([
    ['completed', '前一日的日报已写好'],
    ['empty', '前一天没有记下可写的内容'],
    ['failed', '已开始生成前一日的日报'],
  ])('shows the report 立即生成 asked for as being written until agentd says it is %s', async (end, words) => {
    const brief = await askForOne('scheduled');
    expect(brief.last()).toContain('已开始生成前一日的日报');
    await brief.say('running');
    await waitFor(() => expect(brief.writing()).toContain('生成中'));
    await brief.say(end);
    await waitFor(() => expect(brief.writing()).toBe(''));
    expect(brief.last()).toContain(words);
  });

  it('learns the end of the report from the list when the feed dropped it', async () => {
    const brief = await askForOne('scheduled');
    await brief.say('running');
    await brief.reconnect('empty');
    await waitFor(() => expect(brief.last()).toContain('前一天没有记下可写的内容'));
  });

  it('says at once that the report is already there', async () => {
    const brief = await askForOne('completed');
    expect(brief.last()).toContain('前一日的日报已写好');
  });
});

it('asks for a failed report again only once however often its retry is pressed', () => {
  const failed: ObservationBriefsResponse['attempts'][number] = { id: 'a1', state: 'failed', period: 'weekly', date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 0, attempts: 2,
    error_code: 'brand_new_code', validation_path: null, retry_at: null, automatic_retry: false, can_retry: true };
  const onRetry = vi.fn(() => new Promise<void>(() => {}));
  render(<BriefHealth attempts={[failed]} onRetry={onRetry} />);
  const bar = screen.getByRole('alert');
  expect(bar.textContent).toContain('周报 10月29日起一周 │ 生成失败 │ 已尝试 2 次 │ 原因未知');
  const retry = within(bar).getByRole('button', { name: '重新生成本期' });
  fireEvent.click(retry);
  fireEvent.click(retry);
  expect(onRetry).toHaveBeenCalledTimes(1);
});

it.each([
  ['auth_expired', '对话用的模型账号登录已过期', '打开 AI 引擎设置'],
  ['quota_exhausted', '模型账号余额不足或可用额度已经用完', '打开 AI 引擎设置'],
  ['brand_new_code', '原因未知', '复制诊断信息'],
])('a report that failed with %s says why and what to do', (error_code, why, key) => {
  render(<BriefHealth attempts={[{ id: 'a1', state: 'failed', period: 'daily', date: '2026-10-29', timezone: 'Asia/Shanghai', start: 0, end: 0, updated_at: 0, attempts: 1, error_code, validation_path: null, retry_at: null, automatic_retry: false, can_retry: false }]} onRetry={async () => {}} />);
  const bar = screen.getByRole('alert');
  expect(bar.textContent).toContain(why);
  expect(within(bar).getAllByRole('button')[0]!.textContent).toContain(key);
});
