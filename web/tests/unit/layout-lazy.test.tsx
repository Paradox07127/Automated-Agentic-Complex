// Help loads on the first ask; on 主页 a pointer on a page's key loads that page's chunk.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { Layout } from '../../src/shell/Layout';
import { pageTitle } from '../../src/shell/nav';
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

it('each page is named by a heading, which has focus when a key press brings the user to the page', async () => {
  const root = createRootRoute({ component: Layout });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/home', component: () => <button type="button" onClick={() => void router.navigate({ to: '/memory' })}>记忆</button> }),
      createRoute({ getParentRoute: () => root, path: '/memory', component: () => <p>memory</p> }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/home'] }),
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const key = await screen.findByRole('button', { name: '记忆' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(pageTitle(findRoute('/home')!));
  key.focus();
  fireEvent.click(key);
  await screen.findByText('memory');
  const title = screen.getByRole('heading', { level: 1 });
  expect(title.textContent).toBe(pageTitle(findRoute('/memory')!));
  await waitFor(() => expect(document.activeElement).toBe(title));
});

it('names the open page in the window title', async () => {
  const root = createRootRoute({ component: Layout });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/home', component: () => <button type="button" onClick={() => void router.navigate({ to: '/memory' })}>open</button> }),
      createRoute({ getParentRoute: () => root, path: '/memory', component: () => <button type="button" onClick={() => void router.navigate({ to: '/home' })}>back</button> }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/home'] }),
  });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'open' }));
  await waitFor(() => expect(document.title).toBe(`${pageTitle(findRoute('/memory')!)} — Agentic Complex`));
  fireEvent.click(await screen.findByRole('button', { name: 'back' }));
  await waitFor(() => expect(document.title).toBe(`${pageTitle(findRoute('/home')!)} — Agentic Complex`));
});
