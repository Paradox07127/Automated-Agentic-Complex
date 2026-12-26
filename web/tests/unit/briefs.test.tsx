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
import { BriefHealth } from '../../src/pages/overview/BriefHealth';
import { BriefsSec } from '../../src/pages/overview/BriefsSec';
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
  it('shows the weekly switch from GET settings and posts only the changed key', async () => {
    const spy = install();
    const native = await demoNative();
    render(
      <InFeatures>
        <SettingsHost native={native} recheckPerms={async () => 'denied'}>
          <FeatureRows />
        </SettingsHost>
      </InFeatures>,
    );
    const weekly = await screen.findByRole('switch', { name: '启用每周简报' });
    expect(weekly.getAttribute('aria-checked')).toBe('true');
    await act(async () => fireEvent.click(weekly));
    await waitFor(() => expect(sent(spy, 'POST', '/observation/briefs/settings')).toEqual([['POST', '/observation/briefs/settings', { weekly: false }, undefined]]));
    await waitFor(() => expect(screen.getByRole('switch', { name: '启用每周简报' }).getAttribute('aria-checked')).toBe('false'));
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
    await waitFor(() => expect(sent(spy, 'DELETE', '/observation/briefs/weekly-2026-10-19')).toHaveLength(1));
    await waitFor(() => expect(within(sec).getAllByRole('button', { name: /^(日报|周报) │ / })).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: '简报' })).toBeNull();
  });

  /** The section over a list the test changes, and the feed that says it changed. */
  async function mountList(body: Partial<ObservationBriefsResponse>, answer = 'running') {
    const list = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!;
    const spy = install([
      {
        method: 'GET',
        path: '/observation/briefs',
        handler: (req) => {
          const r = list.handler(req) as { status: number; body: ObservationBriefsResponse };
          return { ...r, body: { ...r.body, ...body } };
        },
      },
      { method: 'POST', path: '/observation/briefs', handler: () => ({ status: 202, body: { id, state: answer } }) },
    ]);
    const subs: Array<[(e: StreamEvent) => void, () => void]> = [];
    vi.spyOn(window.agenticComplex!.feed, 'subscribe').mockImplementation((on, onReload) => (subs.push([on, onReload!]), () => {}));
    mountObserve();
    const sec = await screen.findByRole('region', { name: '简报' });
    await waitFor(() => expect(sent(spy, 'GET', '/observation/briefs')).toHaveLength(1));
    return {
      sec,
      tell: (now: Partial<ObservationBriefsResponse>) => act(async () => (Object.assign(body, now), subs.forEach(([on]) => on({ event: 'observation_brief', id: null, data: '{"state":"deleted"}' })))),
      reconnect: (now: Partial<ObservationBriefsResponse>) => act(async () => (Object.assign(body, now), subs.forEach(([, again]) => again()))),
    };
  }

  it.each(['tell', 'reconnect'] as const)('closes the open report when it is deleted (%s)', async (how) => {
    const page = await mountList({});
    fireEvent.click((await within(page.sec).findAllByRole('button', { name: /^(日报|周报) │ / }))[0]!);
    expect((await screen.findByRole('dialog', { name: '简报' })).textContent).toContain('先定预算报告的模板，再改数字');
    await page[how]({ reports: [] });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '简报' })).toBeNull());
  });

  const id = 'daily-2026-10-28';
  const attempt = (state: 'running' | 'failed'): ObservationBriefsResponse['attempts'][number] => ({ id, state, period: 'daily', date: '2026-10-28', updated_at: 1000, attempts: 1, error_code: null, retry_at: null });
  // Toasts of earlier tests stay queued: the newest one is this click's.
  const last = () => document.querySelector('[aria-live="polite"]')?.lastElementChild?.textContent;
  const ask = async (sec: HTMLElement) => act(async () => fireEvent.click(within(sec).getByRole('button', { name: '立即生成' })));

  it.each([
    ['written', { attempts: [] }, '前一日的日报已写好'],
    ['failed', { reports: [], attempts: [attempt('failed')] }, '已开始生成前一日的日报'],
  ])('shows the report 立即生成 asked for as being written until it is %s', async (end, ended, words) => {
    const page = await mountList({ reports: [], attempts: [attempt('running')] });
    const sec = within(page.sec);
    const report = { name: /^日报 │ 10月28日/ };
    await ask(page.sec);
    await waitFor(() => expect(last()).toContain('已开始生成前一日的日报'));
    expect(sec.getByText('生成中')).toBeTruthy();
    expect(sec.queryByRole('button', report)).toBeNull();
    const done = observeRoutes.find((r) => r.method === 'GET' && r.path === '/observation/briefs')!.handler({} as never) as { body: ObservationBriefsResponse };
    await page.tell({ reports: done.body.reports, ...ended });
    await waitFor(() => expect(sec.queryByText('生成中')).toBeNull());
    await waitFor(() => expect(last()).toContain(words));
    if (end === 'written') {
      fireEvent.keyDown(sec.getByRole('button', report), { key: 'Enter' });
      await screen.findByRole('dialog', { name: '简报' });
    }
  });

  it.each([
    ['completed', '前一日的日报已写好'],
    ['empty', '前一天没有记下可写的内容'],
  ])('says at once when the answer is %s', async (state, words) => {
    const page = await mountList({ reports: [] }, state);
    await ask(page.sec);
    await waitFor(() => expect(last()).toContain(words));
  });
});

it('asks for a failed report again only once however often its retry is pressed', () => {
  const failed: ObservationBriefsResponse['attempts'][number] = { id: 'a1', state: 'failed', period: 'weekly', date: '2026-10-29', updated_at: 0, attempts: 2,
    error_code: 'brand_new_code', retry_at: null };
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
  render(<BriefHealth attempts={[{ id: 'a1', state: 'failed', period: 'daily', date: '2026-10-29', updated_at: 0, attempts: 1, error_code, retry_at: null }]} onRetry={async () => {}} />);
  const bar = screen.getByRole('alert');
  expect(bar.textContent).toContain(why);
  expect(within(bar).getAllByRole('button')[0]!.textContent).toContain(key);
});
