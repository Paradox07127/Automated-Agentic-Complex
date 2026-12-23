// A page whose plug-in is off reads nothing and leads to its switch.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { ChatGate } from '../../src/pages/chat/Gate';
import { MemoryPage } from '../../src/pages/memory/Page';
import { OverviewGate } from '../../src/pages/overview/Gate';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

beforeEach(() => {
  pluginsReset();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** The page's agentd requests and feed subscriptions once it has settled, and its 已关闭 board. */
async function open(Page: RouteComponent, board: string) {
  const { agentd, feed } = window.agenticComplex!;
  const requests = vi.spyOn(agentd, 'request');
  const feeds = vi.spyOn(feed, 'subscribe');
  const router = createRouter({ routeTree: createRootRoute({ component: Page }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  const status = await screen.findByRole('status', { name: board });
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  return { status, reads: requests.mock.calls.map(([m, p]) => `${m} ${p}`), feeds: feeds.mock.calls.length };
}

it.each([
  ['每日简报', OverviewGate, '每日简报', 'plugins.daily_brief'],
  ['任务', TasksGate, '派发任务与定时任务', 'plugins.personal_agent'],
  ['对话', ChatGate, 'AI 对话', 'plugins.light_ai'],
])('%s', async (_, Gate, board, item) => {
  setPlugins({ 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  const { status, reads, feeds } = await open(Gate, board);
  expect(status.textContent).toContain('已关闭');
  expect(reads).toEqual([]);
  expect(feeds).toBe(0);
  fireEvent.click(within(status).getByRole('button', { name: /前往开启/ }));
  expect(new URLSearchParams(window.location.hash.split('?')[1]).get('item')).toBe(item);
});

it('记忆 with AI 对话 off still reads the facts already stored, and no consolidation', async () => {
  setPlugins({ 'plugins.light_ai': false });
  const { reads } = await open(MemoryPage, 'AI 对话');
  expect(reads.filter((r) => /\/memory|\/summary\/runs/.test(r))).toEqual(['GET /memory']);
});
