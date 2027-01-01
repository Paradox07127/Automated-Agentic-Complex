import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { pluginsOn, pluginsReset } from './plugins';
import { installBridge, mountTasksPage } from './tasksPageMount';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  pluginsReset();
});

it('while agentd still has 派发任务与定时任务 off, 定时 shows no list, no error and nothing to create', async () => {
  pluginsOn('personal_agent');
  installBridge(() => ({ status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off' } }));
  mountTasksPage('&tab=sched');
  await act(() => new Promise((r) => setTimeout(r, 300)));
  expect(screen.getByRole('tab', { name: /定时/ })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: '新建定时任务' })).toBeNull();
});

it('and 进行中 says there is nothing, instead of loading for good', async () => {
  pluginsOn('personal_agent');
  installBridge(() => ({ status: 409, body: { error: 'plugin_off' }, error: { code: 'plugin_off' } }));
  mountTasksPage('&tab=run');
  expect(await screen.findByText('没有进行中的任务')).toBeTruthy();
});
