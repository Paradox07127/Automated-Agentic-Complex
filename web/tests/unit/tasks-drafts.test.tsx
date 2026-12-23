import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { pluginsOn, pluginsReset } from './plugins';
import { installBridge, mountTasksPage } from './tasksPageMount';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  pluginsReset();
});

const form = () => screen.queryByRole('form', { name: '新建定时任务' });
const title = () => within(form()!).getByLabelText('标题') as HTMLInputElement;

const discardAsk = async () => within(await screen.findByRole('dialog', { name: '确认放弃未保存的更改？' }));

/** Opens a new schedule's editor over the list and types a title into it. */
async function editor(override?: Parameters<typeof installBridge>[0]) {
  pluginsOn('personal_agent');
  installBridge(override);
  const { router } = mountTasksPage('&tab=sched');
  await waitFor(() => expect(document.querySelectorAll('[data-row]').length).toBeGreaterThan(1));
  fireEvent.click(screen.getByRole('button', { name: '新建定时任务' }));
  await screen.findByRole('form', { name: '新建定时任务' });
  fireEvent.change(title(), { target: { value: '迁移桌面层' } });
  return router;
}

const otherRow = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].find((r) => r.getAttribute('aria-pressed') !== 'true')!;

const leaves: [string, () => void][] = [
  ['ArrowDown', () => fireEvent.keyDown(document, { key: 'ArrowDown' })],
  ['a click on another row', () => fireEvent.click(otherRow())],
  ['a tab switch', () => fireEvent.click(screen.getByRole('tab', { name: /历史记录/ }))],
];

describe('a changed draft is not dropped without asking', () => {
  it.each(leaves)('%s asks first, and 继续编辑 keeps what was typed', async (_, leave) => {
    await editor();
    leave();
    fireEvent.click((await discardAsk()).getByRole('button', { name: /继续编辑/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(title().value).toBe('迁移桌面层');
  });

  it('a changed day alone counts as unsaved, so the closed window keeps the page', async () => {
    await editor();
    fireEvent.change(title(), { target: { value: '' } });
    expect(document.querySelector('[data-unsaved]')).toBeNull();
    fireEvent.click(within(form()!).getByRole('button', { name: /周六/ }));
    expect(document.querySelector('[data-unsaved]')).not.toBeNull();
  });

  it('leaving the page asks first: 继续编辑 stays with what was typed, 放弃更改 leaves', async () => {
    const router = await editor();
    act(() => void router.navigate({ to: '/chat' }));
    fireEvent.click((await discardAsk()).getByRole('button', { name: /继续编辑/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(router.state.location.pathname).toBe('/tasks');
    expect(title().value).toBe('迁移桌面层');
    act(() => void router.navigate({ to: '/chat' }));
    fireEvent.click((await discardAsk()).getByRole('button', { name: '放弃更改' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat'));
  });

  it('a change made while 保存定时 is on its way stays in the editor after it lands', async () => {
    let land!: (r: AgentdResponse<unknown>) => void;
    await editor((method, path) => (path === '/schedules' && method === 'POST' ? new Promise((r) => (land = r)) : null));
    fireEvent.change(within(form()!).getByLabelText('执行指令'), { target: { value: '把桌面层迁到新进程' } });
    fireEvent.keyDown(document, { key: 'Enter', metaKey: true });
    await waitFor(() => expect(land).toBeTruthy());
    fireEvent.change(title(), { target: { value: '迁移桌面层（第二版）' } });
    await act(async () => land({ status: 201, body: { schedule: { schedule_id: 's-new' } } }));
    expect(title().value).toBe('迁移桌面层（第二版）');
  });
});
