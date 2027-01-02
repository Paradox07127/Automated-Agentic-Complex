import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import type { MockRoute } from '../../src/mock/types';
import { EpisodeEvidence } from '../../src/pages/overview/EpisodeEvidence';
import { EpisodeSheet } from '../../src/pages/overview/DayTimeline';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

const DAY = '2026-10-29';
const EPISODE = { id: 7, start: `${DAY}T09:00:00+08:00`, end: `${DAY}T09:40:00+08:00`, created_at: `${DAY}T09:41:00+08:00`, title: '排查 HostLink 断线', apps: ['Xcode'] };

beforeEach(() => {
  pluginsOn('daily_brief');
  notifyManager.setScheduler(queueMicrotask);
});

afterEach(() => {
  pluginsReset();
  setDevMode(true);
  notifyManager.setScheduler(defaultScheduler);
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

/** The sheet for episode 7 over the fake bridge; returns the paths it read. */
function mount(...routes: MockRoute[]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [
      ...routes,
      { method: 'GET', path: '/episodes', handler: () => ({ status: 200, body: { date: DAY, episodes: [EPISODE], threads: [] } }) },
    ],
  });
  const reads: string[] = [];
  window.agenticComplex = {
    ...base,
    agentd: { ...base.agentd, request: (method, path, body) => (method === 'GET' && reads.push(path), base.agentd.request(method, path, body)) },
  };
  const root = createRootRoute({ component: () => <EpisodeSheet ep={`7@${DAY}`} onClose={() => {}} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return reads;
}

it('with 屏幕感知 off reads only the episodes and the memory; no app ranking, task guess, blacklist or state', async () => {
  const reads = mount();
  await screen.findByText('排查 HostLink 断线');
  expect(reads.some((p) => p.startsWith('/episodes?date='))).toBe(true);
  expect(reads.filter((p) => /^\/(task-understanding|attention|blacklist|diag\/state)/.test(p))).toEqual([]);
});

it('keeps the saved episode with 每日简报 off and discards a late source after the switch changes', async () => {
  pluginsReset();
  const source = (text: string) => ({ status: 200, body: { lines: [{ n: 1, tag: 'agent', text }], run: { outcome: 'completed' } } });
  let finish: (() => void) | undefined;
  const reads = mount({
    method: 'GET', path: '/episodes/:id/evidence',
    handler: () => finish ? source('新的出处') : new Promise((r) => (finish = () => r(source('先前的出处')))),
  });
  await screen.findByText(EPISODE.title);
  fireEvent.click(screen.getByRole('button', { name: '查看出处' }));
  await screen.findByRole('button', { name: '开启每日简报' });
  expect(reads).not.toContain('/episodes/7/evidence');
  act(() => pluginsOn('daily_brief'));
  await waitFor(() => expect(finish).toBeTruthy());
  act(() => pluginsReset());
  act(() => pluginsOn('daily_brief'));
  await screen.findByText('新的出处');
  await act(async () => finish!());
  expect(screen.queryByText('先前的出处')).toBeNull();
  act(() => pluginsReset());
  expect(screen.queryByText('新的出处')).toBeNull();
});

it('evidence agentd refuses says why', async () => {
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [{ method: 'GET', path: '/episodes/:id/evidence', handler: () => ({ status: 403, body: { error: 'source_permission_revoked' } }) }],
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <EpisodeEvidence id="7" onClose={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText(/来源授权已撤销/);
});

it.each([[false], [true]])('the source of an episode names its engine, model and time only in developer mode (%s)', async (dev) => {
  setDevMode(dev);
  const run = { backend: 'claude_agent_sdk', model: 'model-x', attempt: 1, duration_ms: 6400, outcome: 'committed', reasons: [] };
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [{ method: 'GET', path: '/episodes/:id/evidence', handler: () => ({ status: 200, body: { lines: [{ n: 1, tag: 'agent', text: '看过日志' }], run } }) }],
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <EpisodeEvidence id="7" onClose={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText('看过日志');
  expect(screen.getByText('记忆已写入')).toBeTruthy();
  for (const figure of ['AI 引擎', 'model-x', '用时', '原始事实单']) expect(screen.queryByText(figure) != null).toBe(dev);
});

it('labels summary evidence as a work record instead of Other', async () => {
  const line = { n: 1, tag: 'summary', text: JSON.stringify({ source_id: 'tl-1', kind: 'summary', content: '排查 HostLink 断线' }) };
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [{ method: 'GET', path: '/episodes/:id/evidence', handler: () => ({ status: 200, body: { lines: [line], run: { outcome: 'committed' } } }) }],
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <EpisodeEvidence id="7" onClose={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText(/排查 HostLink 断线/);
  expect(screen.getByText('工作记录')).toBeTruthy();
  expect(screen.queryByText('其他')).toBeNull();
});
