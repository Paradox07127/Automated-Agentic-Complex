// Help loads on the first ask; on 主页 a pointer on a page's key loads that page's chunk.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { openHelp } from '../../src/features/help';
import { Layout } from '../../src/shell/Layout';
import { findRoute } from '../../src/shell/registry';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  stubMatchMedia();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function mount(path = '/', page?: () => React.ReactNode) {
  const root = createRootRoute({ component: Layout });
  const tree = page ? root.addChildren([createRoute({ getParentRoute: () => root, path, component: page })]) : root;
  const router = createRouter({ routeTree: tree, history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it('opens help on the first ask', async () => {
  mount();
  await screen.findByRole('navigation', { name: '主导航' });
  act(() => openHelp());
  expect(await screen.findByRole('dialog', { name: '帮助' })).toBeTruthy();
});

it('on 主页, a pointer on a page key loads that page, and not one whose plug-in is off', async () => {
  pluginsOn();
  const character = vi.spyOn(findRoute('/character')!.component, 'preload').mockResolvedValue();
  const tasks = vi.spyOn(findRoute('/tasks')!.component, 'preload').mockResolvedValue();
  mount('/home', () => (
    <div data-page="home">
      <button type="button" aria-label="角色"><span>角色</span></button>
      <button type="button" aria-label="任务">任务</button>
    </div>
  ));
  const key = await screen.findByRole('button', { name: '角色' });
  fireEvent.pointerOver(key.firstElementChild!);
  expect(character).toHaveBeenCalledOnce();
  // The defaults leave 派发任务与定时任务 and 编程会话 off.
  pluginsReset();
  fireEvent.pointerOver(screen.getByRole('button', { name: '任务' }));
  expect(tasks).not.toHaveBeenCalled();
});
