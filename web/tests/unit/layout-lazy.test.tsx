// The shell's panels load on first use: what is typed after ⌘K while the palette's code loads lands in its field, not on the
// page; help opens on the first ask; on 主页 a pointer on a page's key loads that page's chunk.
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

it('puts what is typed between ⌘K and the palette into its field, and none of it reaches the page', async () => {
  mount();
  await screen.findByRole('navigation', { name: '主导航' });
  const page = vi.fn();
  window.addEventListener('keydown', page);
  act(() => void fireEvent.keyDown(window, { key: 'k', metaKey: true }));
  for (const key of ['周', '报']) act(() => void fireEvent.keyDown(document.body, { key }));
  const input = await screen.findByRole('combobox', { name: '命令' });
  expect((input as HTMLInputElement).value).toBe('周报');
  expect(page.mock.calls.map(([e]) => (e as KeyboardEvent).key)).toEqual(['k']);
  window.removeEventListener('keydown', page);
});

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
