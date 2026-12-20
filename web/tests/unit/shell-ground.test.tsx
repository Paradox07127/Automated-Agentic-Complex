// Which pages' own ground runs on under the shell's top, and where the edge ornaments leave out the right edge.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { Layout } from '../../src/shell/Layout';
import { stubMatchMedia } from './mediaStub';

async function mountAt(path: string) {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const page = createRoute({ getParentRoute: () => root, path, component: () => <p>page</p> });
  const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: [`${path}?still=1`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByText('page');
  return {
    underTop: document.querySelector('main')!.hasAttribute('data-under-top'),
    panel: document.querySelector('[data-stub="DecoLayer"]')!.hasAttribute('data-panel'),
    ground: document.querySelector('main [data-stub="Ground"]')?.getAttribute('data-tone') ?? null,
  };
}

afterEach(cleanup);

describe('the shell ground', () => {
  it('lays one ground under every page from the window top down, so the top has no band of its own; 角色 keeps its stage', async () => {
    const seen: Record<string, string | null> = {};
    for (const path of ['/memory', '/chat', '/settings', '/features', '/tasks', '/character']) {
      seen[path] = (await mountAt(path)).ground;
      cleanup();
    }
    // The test window is dark: the dark ground (the light theme's is paper).
    expect(seen).toEqual({ '/memory': 'dark', '/chat': 'dark', '/settings': 'dark', '/features': 'dark', '/tasks': 'dark', '/character': null });
  });

  it('runs 设置 and 功能 under the top, as the stage of 角色, so no band of the shell ground sits over their own', async () => {
    const seen: Record<string, boolean> = {};
    for (const path of ['/settings', '/features', '/character', '/tasks']) {
      seen[path] = (await mountAt(path)).underTop;
      cleanup();
    }
    expect(seen).toEqual({ '/settings': true, '/features': true, '/character': true, '/tasks': false });
  });

  it('leaves the right edge mark, its ruler and the lattice out on 角色, whose rail runs along that edge', async () => {
    const seen: Record<string, boolean> = {};
    for (const path of ['/character', '/settings']) {
      seen[path] = (await mountAt(path)).panel;
      cleanup();
    }
    expect(seen).toEqual({ '/character': true, '/settings': false });
  });
});
