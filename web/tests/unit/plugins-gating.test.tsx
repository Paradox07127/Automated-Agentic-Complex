// A plug-in that is off reads nothing.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { readRunningTasks } from '../../src/pages/character/api';
import { ChatPage } from '../../src/pages/chat/Page';
import { MemoryPage } from '../../src/pages/memory/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  setDevMode(false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
});

describe('core pages with the plug-ins at their defaults', () => {
  function spyPaths() {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    const paths: string[] = [];
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      paths.push(path.split('?')[0]!);
      return (await real(method, path, body)) as never;
    });
    return paths;
  }
  // `/agent/interactions` is AI 对话's (PendingReads): a reply may wait for an approval with 派发任务 off.
  const OFF_READS = /^\/(agent\/(tasks|runs)|tasks|schedules|observation|memory\/tasks)(\/|$)/;

  it('read nothing of 派发任务与定时任务, 屏幕感知 or 日报与简报 on 对话 and 记忆, and 记忆 opens on 档案 with 项目 and 回顾 已关闭', async () => {
    const paths = spyPaths();
    for (const Page of [ChatPage, MemoryPage]) {
      const root = createRootRoute({ component: Page });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&view=list'] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      if (Page === MemoryPage) {
        await screen.findByRole('button', { name: /^档案/ }, { timeout: 3000 });
        expect(screen.getByRole('tab', { name: /^档案/ }).getAttribute('aria-selected')).toBe('true');
        for (const [name, off] of [['项目', '每日简报'], ['回顾', '屏幕感知']] as const) {
          fireEvent.click(screen.getByRole('tab', { name }));
          expect(within(await screen.findByRole('status', { name: off })).getByText('已关闭')).toBeTruthy();
        }
      } else await screen.findByRole('region', { name: '消息' }, { timeout: 3000 });
      // The reads a page starts on mount have gone out.
      await act(async () => new Promise((r) => setTimeout(r, 300)));
      cleanup();
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => OFF_READS.test(p))).toEqual([]);
  });

  it('switch characters without asking 派发任务与定时任务 for running tasks', async () => {
    const paths = spyPaths();
    expect(await readRunningTasks()).toEqual([]);
    expect(paths).toEqual([]);
  });
});
