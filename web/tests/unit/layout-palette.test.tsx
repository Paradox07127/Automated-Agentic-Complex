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

it('opens the palette on ⌘K and closes it on the next', async () => {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  expect(screen.queryByRole('listbox')).toBeNull();
  act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
  expect(await screen.findByRole('listbox')).toBeTruthy();
  act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('⌘N navigates to /tasks create outside 开发者模式, even when 每日简报 is off', async () => {
  setDevMode(false);
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  setPlugins({ 'plugins.personal_agent': true, 'plugins.daily_brief': false });
  act(() => void fireEvent.keyDown(window, { key: 'n', metaKey: true }));
  expect(window.location.hash).toMatch(/^#\/tasks\?/);
  expect(window.location.hash).toContain('create=role');
});

it('⌘N with 派发任务与定时任务 off lands on its card on 功能 and opens no editor', async () => {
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
  setPlugins({ 'plugins.personal_agent': false });
  act(() => void fireEvent.keyDown(window, { key: 'n', metaKey: true }));
  expect(window.location.hash).toBe('#/features?item=plugins.personal_agent&focus=set-plugins.personal_agent');
  expect(window.location.hash).not.toContain('create=');
});
