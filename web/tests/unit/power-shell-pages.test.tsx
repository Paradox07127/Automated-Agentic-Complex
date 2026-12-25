// A page whose plug-in is off reads nothing and leads to its switch.
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { readRunningTasks } from '../../src/pages/character/api';
import { ChatGate } from '../../src/pages/chat/Gate';
import { ChatPage } from '../../src/pages/chat/Page';
import { MemoryPage } from '../../src/pages/memory/Page';
import { TasksGate } from '../../src/pages/tasks/Gate';
import { pluginsReset, setPlugins } from './plugins';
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

/** The page's agentd requests and feed subscriptions once it has settled, and the part named `name`: its 已关闭 board unless `role` says another. */
async function open(Page: RouteComponent, name: string | RegExp, role = 'status') {
  const { agentd, feed } = window.agenticComplex!;
  const requests = vi.spyOn(agentd, 'request');
  const feeds = vi.spyOn(feed, 'subscribe');
  const router = createRouter({ routeTree: createRootRoute({ component: Page }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  const part = await screen.findByRole(role, { name });
  await act(async () => new Promise((r) => setTimeout(r, 50)));
  return { part, reads: requests.mock.calls.map(([m, p]) => `${m} ${p}`), feeds: feeds.mock.calls.length };
}

it.each([
  ['任务', TasksGate, 'AI 对话', 'plugins.light_ai'],
  ['对话', ChatGate, 'AI 对话', 'plugins.light_ai'],
])('%s', async (_, Gate, board, item) => {
  setPlugins({ 'plugins.light_ai': false });
  const { part, reads, feeds } = await open(Gate, board);
  expect(part.textContent).toContain('已关闭');
  expect(reads).toEqual([]);
  expect(feeds).toBe(0);
  fireEvent.click(within(part).getByRole('button', { name: /前往开启/ }));
  expect(new URLSearchParams(window.location.hash.split('?')[1]).get('item')).toBe(item);
});

it('记忆 with AI 对话 off still reads the facts already stored, and no consolidation', async () => {
  setPlugins({ 'plugins.light_ai': false });
  const { reads } = await open(MemoryPage, 'AI 对话');
  expect(reads.filter((r) => /\/memory|\/summary\/runs/.test(r))).toEqual(['GET /memory']);
});

// AI 对话 keeps approvals, her questions and its own memory reads. Saved summaries and episodes remain accessible.
const OFF_READS = /^GET \/(agent\/(runs|scopes)|work|sessions|observation\/(sources|briefs)|attention\/summary|task-understanding|episodes\/[^/]+\/evidence)(\/|\?|$)/;

it('对话 with the plug-ins at their defaults reads nothing of 派发任务与定时任务, 屏幕感知 or 日报与简报', async () => {
  const { reads } = await open(ChatPage, '消息', 'region');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter((r) => OFF_READS.test(r))).toEqual([]);
});

it('记忆 with the plug-ins at their defaults reads nothing of them either, and opens on 档案 with 项目 and 回顾 已关闭', async () => {
  const { reads } = await open(MemoryPage, /^档案/, 'button');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.filter((r) => OFF_READS.test(r))).toEqual([]);
  expect(screen.getByRole('tab', { name: /^档案/ }).getAttribute('aria-selected')).toBe('true');
  for (const [name, off] of [['项目', '每日简报'], ['回顾', '屏幕感知']] as const) {
    fireEvent.click(screen.getByRole('tab', { name }));
    expect(within(await screen.findByRole('status', { name: off })).getByText('已关闭')).toBeTruthy();
  }
  const { calls } = vi.mocked(window.agenticComplex!.agentd.request).mock;
  expect(calls.filter(([m, p]) => OFF_READS.test(`${m} ${p}`))).toEqual([]);
});

it('项目 with 屏幕感知 off shows the projects already kept', async () => {
  setPlugins({ 'plugins.daily_brief': true, 'plugins.screen_awareness': false });
  const { agentd } = window.agenticComplex!;
  const answer = agentd.request.bind(agentd);
  agentd.request = (async (...args: Parameters<typeof answer>) =>
    args[1] === '/memory/projects' ? { status: 200, body: { projects: [{ project: '渲染器', last_at: 1, sessions: 1, next_steps: [], days: [] }] } } : answer(...args)) as typeof answer;
  await open(MemoryPage, /^档案/, 'button');
  fireEvent.click(screen.getByRole('tab', { name: '项目' }));
  expect((await screen.findAllByText('渲染器')).length).toBeGreaterThan(0);
  expect(screen.queryByText('已关闭')).toBeNull();
  expect(screen.getByRole('tab', { name: '项目' }).hasAttribute('data-dormant')).toBe(false);
});

it('a character switch asks 派发任务与定时任务 for no running tasks while it is off', async () => {
  const requests = vi.spyOn(window.agenticComplex!.agentd, 'request');
  expect(await readRunningTasks()).toEqual([]);
  expect(requests).not.toHaveBeenCalled();
});
