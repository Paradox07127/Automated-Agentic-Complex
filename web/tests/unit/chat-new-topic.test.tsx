// 对话页：新话题在话题列表读回它之后才选中；在那之前屏上仍是原来的话题，也不去别的角色列表里找它。
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW, WIRE_CONVERSATIONS } from '../../src/mock/fixtures';
import { C1 } from '../../src/mock/fixtures/ids';
import { ChatPage } from '../../src/pages/chat/Page';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  pluginsOn();
  notifyManager.setScheduler(queueMicrotask);
});

afterEach(() => {
  pluginsReset();
  notifyManager.setScheduler(defaultScheduler);
  cleanup();
  vi.useRealTimers();
  delete window.agenticComplex;
});

it('a new topic is selected only once the list has it; until then the open topic stays on screen', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const made = { ...WIRE_CONVERSATIONS.find((c) => c.id === C1)!, id: 'conv-new', title: '', active: true, pinned: false, archived: false };
  let rows = [...WIRE_CONVERSATIONS];
  let open: (() => void) | null = null;
  const gets: string[] = [];
  const base = createFakeBridge({
    surface: 'main',
    still: true,
    routes: [
      {
        method: 'GET',
        path: '/conversations',
        handler: async (req) => {
          gets.push(req.query.get('character') ?? '');
          // The refresh after the POST waits for `open`.
          if (rows.includes(made)) await new Promise<void>((r) => (open = r));
          return { status: 200, body: { conversations: rows, busy: false } };
        },
      },
      { method: 'POST', path: '/conversations', handler: () => ((rows = [made, ...WIRE_CONVERSATIONS.map((c) => ({ ...c, active: false }))]), { status: 201, body: made }) },
      { method: 'GET', path: '/conversations/conv-new/turns', handler: () => ({ status: 200, body: { turns: [], before: null } }) },
    ],
  });
  window.agenticComplex = { ...base, feed: { subscribe: () => () => {} } };
  const root = createRootRoute({ component: ChatPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <ToastHost />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const thread = await screen.findByRole('region', { name: '消息' });
  await within(thread).findByText('按项目分组，不要按日期。');
  const before = gets.length;
  fireEvent.click(within(screen.getByRole('navigation', { name: '话题' })).getByRole('button', { name: '新话题' }));
  await waitFor(() => expect(open).not.toBeNull());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(within(thread).queryByText('按项目分组，不要按日期。')).not.toBeNull();
  expect(gets.slice(before).filter((c) => c !== 'si')).toEqual([]);
  await act(async () => open!());
  await waitFor(() => expect(within(thread).queryByText('按项目分组，不要按日期。')).toBeNull());  expect(within(screen.getByRole('navigation', { name: '话题' })).getByRole('textbox', { name: '话题名称' })).toBeTruthy();
});
