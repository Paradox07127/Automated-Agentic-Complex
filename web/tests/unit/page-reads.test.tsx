// The one place a page speaks of its reads: above it.
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { get } from '../../src/bridge/agentd';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { PageReads } from '../../src/features/fix';
import { PageIssues, ReadIssue, type RegionSource } from '../../src/ui';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

type Answer = { status: number; body: unknown; error?: { code: string } };
const OFFLINE: Answer = { status: 0, body: null, error: { code: 'offline' } };
const FAULT: Answer = { status: 503, body: null, error: { code: 'unavailable' } };
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const bars = () => [...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status')].map((b) => b.textContent ?? '');

/** A page of two agentd reads, the second read again each minute, wired as main.tsx does. `answers`: each read's replies as they are sent. */
async function mount() {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const asked: Array<(a: Answer) => void> = [];
  bridge.agentd.request = () => new Promise((resolve) => asked.push(resolve as never));
  const snap = await bridge.app.runtime();
  const followers = new Set<(s: RuntimeSnapshot) => void>();
  bridge.app.onRuntime = (cb) => (followers.add(cb), cb(snap), () => void followers.delete(cb));
  window.agenticComplex = bridge;
  const client = createQueryClient();
  refetchFailedWhenAgentdUp(client, (cb) => bridge.app.onRuntime(cb));
  const Page = () => (
    <>
      <ReadIssue q={useQuery({ queryKey: ['a'], queryFn: () => get('/a') })} what="会话" />
      <ReadIssue q={useQuery({ queryKey: ['b'], queryFn: () => get('/b'), refetchInterval: 60_000 })} what="统计" />
      <ReadIssue shell q={useQuery({ queryKey: ['log'], queryFn: () => Promise.reject(new Error('EACCES')), enabled: false })} what="日志" />
    </>
  );
  render(<QueryClientProvider client={client}><PageReads><Page /></PageReads></QueryClientProvider>);
  await wait(0);
  const answer = async (a: Answer) => {
    for (const r of asked.splice(0)) r(a);
    await wait(0);
  };
  return { client, answer, link: (agentd_connection: RuntimeSnapshot['agentd_connection']) => act(async () => followers.forEach((f) => f({ ...snap, agentd_connection }))) };
}

it('a first read that takes long is told once, with how long it has taken', async () => {
  await mount();
  await wait(12_000);
  expect(bars()).toEqual(['仍在读取会话、统计 │ 已等待 12 秒']);
});

it('while the reads run again after agentd is back, none is said to have failed', async () => {
  const { answer, link } = await mount();
  await link('offline');
  await answer(OFFLINE);
  await wait(20_000);
  expect(bars().join()).toContain('后台服务');
  await link('connected');
  expect(bars()).toEqual([]);
  await wait(3000);
  expect(bars()).toEqual([]);
  await answer({ status: 200, body: {} });
  expect(bars()).toEqual([]);
});

it('a read that fails again each minute keeps its bar while it runs', async () => {
  const { answer } = await mount();
  await answer(FAULT);
  const [bar] = bars();
  expect(bar).toContain('读取会话、统计失败');
  await wait(61_000);
  expect(bars()).toEqual([bar]);
  await answer(FAULT);
  expect(bars()).toEqual([bar]);
});

it('a read of the shell that fails is told also while agentd is away', async () => {
  const { client, answer, link } = await mount();
  await link('offline');
  await answer(OFFLINE);
  await act(async () => void client.getQueryCache().find({ queryKey: ['log'] })!.fetch().catch(() => {}));
  await wait(0);
  expect(bars().join()).toContain('读取日志失败：EACCES');
  expect(bars().join()).toContain('后台服务正在恢复');
  expect(bars().join()).not.toContain('读取会话');
});

it('a read that is no query is told while it fails and no longer once it came through', () => {
  const page = (q: RegionSource<unknown>) => <PageIssues><ReadIssue shell q={q} what="日志" /></PageIssues>;
  const { rerender } = render(page({ status: 'error', data: undefined, error: new Error('EACCES') }));
  expect(bars()).toHaveLength(1);
  rerender(page({ status: 'pending', data: undefined, error: null }));
  expect(bars()).toHaveLength(1);
  rerender(page({ status: 'success', data: undefined, error: null }));
  expect(bars()).toEqual([]);
});

describe('a config.json that cannot be read', () => {
  const NO_FOLDER = { code: 'failed', detail: '未配置角色库目录' };
  const UNREADABLE = { code: 'config_unreadable', detail: 'config.json' };
  /** A page whose one read of the shell fails with `error`, or that reads nothing, as the shell pushes `states` one after the other. */
  async function told(error: unknown, states: Partial<RuntimeSnapshot>[]) {
    const bridge = createFakeBridge({ surface: 'main', still: true });
    const snap = await bridge.app.runtime();
    let push!: (s: RuntimeSnapshot) => void;
    bridge.app.onRuntime = (cb) => ((push = cb), () => {});
    window.agenticComplex = bridge;
    render(<PageReads page="tasks">{error != null && <ReadIssue shell q={{ status: 'error', data: undefined, error }} what="角色" />}</PageReads>);
    return states.map((state) => (act(() => push({ ...snap, ...state })), bars()));
  }

  it.each([
    ['before the app started', { config_error: 'JSON 无效', agentd_connection: 'offline' }, NO_FOLDER],
    ['while the app runs', { config_broke: 'JSON 无效' }, UNREADABLE],
  ] as const)('is told once on a page that reads nothing and on one it keeps from reading, and no longer once it loads: broken %s', async (_, broken, error) => {
    for (const read of [null, error]) {
      const [bad, good] = await told(read, [broken, {}]);
      expect(bad).toHaveLength(1);
      expect(bad![0]).toMatch(/配置文件读取失败.*JSON 无效/);
      if (read === null) expect(good).toEqual([]);
      cleanup();
    }
  });

  it('is not what a missing Operator folder is told as', async () => {
    const [bad] = await told(NO_FOLDER, [{}]);
    expect(bad).toEqual([expect.stringContaining('未配置角色库目录')]);
  });
});
