import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { EpisodeEvidence } from '../../src/pages/overview/EpisodeEvidence';
import { EpisodeSheet } from '../../src/pages/overview/DayTimeline';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

const DAY = '2026-10-29';
const EPISODE = { id: 7, start: `${DAY}T09:00:00+08:00`, end: `${DAY}T09:40:00+08:00`, created_at: `${DAY}T09:41:00+08:00`, title: '排查 HostLink 断线', apps: ['Xcode'] };

beforeEach(() => notifyManager.setScheduler(queueMicrotask));

afterEach(() => {
  pluginsReset();
  localStorage.removeItem('ef.devMode');
  notifyManager.setScheduler(defaultScheduler);
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

/** The sheet for episode 7 over the fake bridge; returns the paths it read. */
function mount() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const base = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [
      { method: 'GET', path: '/episodes', handler: () => ({ status: 200, body: { date: DAY, enabled: true, episodes: [EPISODE], threads: [] } }) },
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
  pluginsOn('daily_brief', 'light_ai');
  const reads = mount();
  await screen.findByText('排查 HostLink 断线');
  expect(reads.some((p) => p.startsWith('/episodes?date='))).toBe(true);
  expect(reads.filter((p) => /^\/(task-understanding|attention|blacklist|diag\/state)/.test(p))).toEqual([]);
});

it('evidence agentd refuses for a setting names that setting', async () => {
  window.agenticComplex = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [{ method: 'GET', path: '/episodes/:id/evidence', handler: () => ({ status: 403, body: { error: 'page_text_off' } }) }],
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <EpisodeEvidence id="7" onClose={() => {}} />
    </QueryClientProvider>,
  );
  await screen.findByText(/未开启读取窗口文字/);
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
