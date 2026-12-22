import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { resetSchedules } from '../../src/mock/schedules';
import { TasksPage } from '../../src/pages/tasks/Page';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  localStorage.clear();
  pluginsReset();
});

/** `write` may answer a write before the mock does; undefined passes it on. */
function mountTasks(write: (path: string) => Promise<AgentdResponse<unknown>> | undefined = () => undefined) {
  resetSchedules();
  setDevMode(false);
  pluginsOn('personal_agent');
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  const read = bridge.agentd.request.bind(bridge.agentd);
  vi.spyOn(bridge.agentd, 'request').mockImplementation(((method: string, path: string, body?: unknown) =>
    (method === 'GET' ? undefined : write(path)) ?? read(method as 'GET', path, body)) as typeof bridge.agentd.request);
  const root = createRootRoute({ component: () => <TasksPage /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/tasks?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const form = () => screen.queryByRole('form', { name: '派发任务' });
const title = () => within(form()!).getByLabelText('标题') as HTMLInputElement;
const leaveAsk = () => screen.queryByRole('dialog', { name: '确认放弃未保存的更改？' });

/** Opens a new task editor over the list, typing a title into it when `typed` is given. */
async function editor(typed?: string, write?: Parameters<typeof mountTasks>[0]) {
  const router = mountTasks(write);
  await waitFor(() => expect(document.querySelectorAll('[data-row]').length).toBeGreaterThan(1));
  fireEvent.keyDown(document, { key: 'n', metaKey: true });
  await screen.findByRole('form', { name: '派发任务' });
  if (typed) fireEvent.change(title(), { target: { value: typed } });
  return router;
}

const otherRow = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].find((r) => r.getAttribute('aria-pressed') !== 'true')!;

const leaves: [string, () => void][] = [
  ['⌘N', () => fireEvent.keyDown(document, { key: 'n', metaKey: true })],
  ['ArrowDown', () => fireEvent.keyDown(document, { key: 'ArrowDown' })],
  ['a click on another row', () => fireEvent.click(otherRow())],
  ['a tab switch', () => fireEvent.click(screen.getByRole('tab', { name: /历史记录/ }))],
];

describe('tasks page: a changed draft is not dropped without asking', () => {
  for (const [what, act] of leaves) {
    it(`${what} over a changed draft asks first, and 继续编辑 keeps what was typed`, async () => {
      await editor('迁移桌面层');
      act();
      const ask = await screen.findByRole('dialog', { name: '确认放弃未保存的更改？' });
      fireEvent.click(within(ask).getByRole('button', { name: /继续编辑/ }));
      await waitFor(() => expect(leaveAsk()).toBeNull());
      expect(title().value).toBe('迁移桌面层');
    });
  }

  it('leaving the page over a changed draft asks first: 继续编辑 stays with what was typed, 放弃更改 leaves', async () => {
    const router = await editor('迁移桌面层');
    act(() => void router.navigate({ to: '/chat' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '确认放弃未保存的更改？' })).getByRole('button', { name: /继续编辑/ }));
    await waitFor(() => expect(leaveAsk()).toBeNull());
    expect(router.state.location.pathname).toBe('/tasks');
    expect(title().value).toBe('迁移桌面层');
    act(() => void router.navigate({ to: '/chat' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '确认放弃未保存的更改？' })).getByRole('button', { name: '放弃更改' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat'));
  });

  it('a change made while 立即派发 is on its way stays in the editor after it lands', async () => {
    let land: ((r: AgentdResponse<unknown>) => void) | null = null;
    await editor('迁移桌面层', (path) => (path === '/agent/jobs' ? new Promise((r) => (land = r)) : undefined));
    fireEvent.change(within(form()!).getByLabelText('任务要求'), { target: { value: '把桌面层迁到新进程' } });
    fireEvent.keyDown(document, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(land).not.toBeNull());
    fireEvent.change(title(), { target: { value: '迁移桌面层（第二版）' } });
    await act(async () => land!({ status: 202, body: { job_id: 'a'.repeat(32) } }));
    expect(form()).not.toBeNull();
    expect(title().value).toBe('迁移桌面层（第二版）');
  });

  it('放弃更改 does what was asked: the row click selects that row', async () => {
    await editor('迁移桌面层');
    const row = otherRow();
    fireEvent.click(row);
    fireEvent.click(within(await screen.findByRole('dialog', { name: '确认放弃未保存的更改？' })).getByRole('button', { name: '放弃更改' }));
    await waitFor(() => expect(form()).toBeNull());
    await waitFor(() => expect(document.querySelector(`[data-row="${CSS.escape(row.getAttribute('data-row')!)}"]`)?.getAttribute('aria-pressed')).toBe('true'));
  });
});

describe('tasks page: leaving the editor', () => {
  const bar = () => document.querySelector<HTMLElement>('[data-tasks-bar]')!;
  const leaveBy: [string, () => void][] = [
    ['取消', () => fireEvent.click(within(bar()).getByRole('button', { name: /^取消/ }))],
    ['Esc', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ];
  for (const [what, leave] of leaveBy) {
    it(`${what} hands focus to the new key that takes its place in the foot`, async () => {
      await editor();
      leave();
      await waitFor(() => expect(form()).toBeNull());
      expect(document.activeElement).toBe(within(bar()).getByRole('button', { name: /^派发任务/ }));
    });
  }
});
