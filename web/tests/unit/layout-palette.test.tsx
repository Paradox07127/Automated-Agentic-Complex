// Shell: ⌘K opens and closes the palette, whose code loads apart from the shell's; ⌘N opens the task editor, or with 派发任务与定时任务
// off that plug-in's card on 功能.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { setDevMode } from '../../src/shell/devMode';
import { Layout } from '../../src/shell/Layout';
import { setPlugins } from '../../src/shell/plugins';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  localStorage.clear();
  delete window.agenticComplex;
});

const mountLayout = async () => {
  setDevMode(false);
  window.location.hash = '';
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
};

it('⌘N with 派发任务与定时任务 off lands on its card on 功能, says why, and opens no editor', async () => {
  await mountLayout();
  setPlugins({ 'plugins.personal_agent': false });
  act(() => void fireEvent.keyDown(window, { key: 'n', metaKey: true }));
  expect(window.location.hash).toBe('#/features?item=plugins.personal_agent&focus=set-plugins.personal_agent');
  expect(window.location.hash).not.toContain('create=');
  expect(await screen.findByText('没能新建任务 │ 已关闭：请在「功能」开启「派发任务与定时任务」')).toBeTruthy();
});

it('⌘K while a dialog is open opens no palette behind it', async () => {
  await mountLayout();
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('role', 'dialog');
  try {
    act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
    expect(screen.queryByRole('combobox', { name: '命令' })).toBeNull();
  } finally {
    dialog.remove();
  }
});

it('⌘N in the open palette closes it and opens the task editor', async () => {
  await mountLayout();
  setPlugins({ 'plugins.personal_agent': true, 'plugins.light_ai': true });
  act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
  const input = await screen.findByRole('combobox', { name: '命令' });
  act(() => void fireEvent.keyDown(input, { key: 'n', metaKey: true }));
  expect(screen.queryByRole('combobox', { name: '命令' })).toBeNull();
  expect(window.location.hash).toContain('create=role');
});
