// 总览的片段抽屉：片段按每日简报读，屏幕感知关时照样显示；只读片段、记忆和应用排名。
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { NOW } from '../../src/mock/fixtures';
import { EpisodeSheet } from '../../src/pages/overview/DayTimeline';
import { pluginsOn, pluginsReset } from './plugins';

const DAY = '2026-10-29';
const EPISODE = { id: 7, start: `${DAY}T09:00:00+08:00`, end: `${DAY}T09:40:00+08:00`, created_at: `${DAY}T09:41:00+08:00`, title: '排查 HostLink 断线', apps: ['Xcode'] };
/** What agentd answers while 屏幕感知 is off. */
const OFF_STATE = { ...DIAG_STATE, observation: { ...DIAG_STATE.observation, off: true } };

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
      { method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: OFF_STATE }) },
    ],
  });
  const reads: string[] = [];
  window.agenticComplex = {
    ...base,
    agentd: { ...base.agentd, request: (method, path, body) => (method === 'GET' && reads.push(path), base.agentd.request(method, path, body)) },
  };
  const root = createRootRoute({ component: () => <EpisodeSheet ep={`7@${DAY}`} onClose={() => {}} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  // The overview under the sheet has read the state already.
  const client = createQueryClient();
  client.setQueryData(DIAG_STATE_KEY, OFF_STATE);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return reads;
}

describe('the episode sheet with 屏幕感知 off and 每日简报 on', () => {
  beforeEach(() => pluginsOn('daily_brief', 'light_ai'));

  it('shows the episode instead of loading on', async () => {
    mount();
    expect(await screen.findByText('排查 HostLink 断线')).toBeTruthy();
  });

  it('reads only the episodes and the memory; no app ranking, task guess, browser, blacklist or state', async () => {
    const reads = mount();
    await screen.findByText('排查 HostLink 断线');
    expect(reads.some((p) => p.startsWith('/episodes?date='))).toBe(true);
    expect(reads.filter((p) => /^\/(task-understanding|attention|blacklist|diag\/state)/.test(p))).toEqual([]);
  });

  it('排除 the app is off, with the reason', async () => {
    mount();
    const exclude = await screen.findByRole('button', { name: '排除 Xcode' });
    expect(exclude.getAttribute('aria-disabled')).toBe('true');
    expect(exclude.getAttribute('title')).toBe('已关闭：请在「功能」开启「屏幕感知」');
  });
});
