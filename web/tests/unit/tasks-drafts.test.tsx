// 任务页：编辑器里改过的草稿，⌘N、上下键、点另一行、切页签都先问一句，选「继续编辑」后内容还在；没改过的草稿直接照做。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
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

function mountTasks() {
  resetSchedules();
  setDevMode(false);
  pluginsOn('personal_agent');
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation(() => () => {});
  vi.spyOn(bridge.diag, 'subscribe').mockImplementation(() => () => {});
  const root = createRootRoute({ component: () => <TasksPage /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/tasks?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const form = () => screen.queryByRole('form', { name: '派发任务' });
const title = () => within(form()!).getByLabelText('标题') as HTMLInputElement;
const leaveAsk = () => screen.queryByRole('dialog', { name: '确认放弃未保存的更改？' });

/** Opens a new task editor over the list, typing a title into it when `typed` is given. */
async function editor(typed?: string) {
  mountTasks();
  await waitFor(() => expect(document.querySelectorAll('[data-row]').length).toBeGreaterThan(1));
  fireEvent.keyDown(document, { key: 'n', metaKey: true });
  await screen.findByRole('form', { name: '派发任务' });
  if (typed) fireEvent.change(title(), { target: { value: typed } });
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

  for (const [what, act] of leaves.slice(1)) {
    it(`${what} over an unchanged draft leaves the editor at once`, async () => {
      await editor();
      act();
      await waitFor(() => expect(form()).toBeNull());
      expect(leaveAsk()).toBeNull();
    });
  }

  it('⌘N over an unchanged draft opens a fresh one at once', async () => {
    await editor();
    fireEvent.keyDown(document, { key: 'n', metaKey: true });
    expect(leaveAsk()).toBeNull();
    expect(form()).not.toBeNull();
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
