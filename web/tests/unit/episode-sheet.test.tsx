import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { EpisodeSheet } from '../../src/pages/overview/DayTimeline';
import { pluginsOn, pluginsReset } from './plugins';

const DAY = '2026-10-29';
const EPISODE = { id: 7, start: `${DAY}T09:00:00+08:00`, end: `${DAY}T09:40:00+08:00`, created_at: `${DAY}T09:41:00+08:00`, title: '排查 HostLink 断线', apps: ['Xcode'] };

beforeEach(() => notifyManager.setScheduler(queueMicrotask));

afterEach(() => {
  pluginsReset();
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
