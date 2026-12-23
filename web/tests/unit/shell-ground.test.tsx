// Which pages' own ground runs on under the shell's top, and where the edge ornaments leave out the right edge.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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
  const ornaments = document.querySelector('[data-stub="DecoLayer"]')!;
  expect(ornaments.querySelector('[data-deco]')).not.toBeNull();
  expect(ornaments.querySelector('[data-deco="barcode"], [data-deco="serial"]')).toBeNull();
  return document.querySelector('main')!.hasAttribute('data-under-top');
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.kit;
});

it('lets each page with its own ground extend it beneath the top bar', async () => {
  document.documentElement.dataset.kit = '';
  for (const path of ['/settings', '/features', '/memory', '/tasks', '/overview', '/character', '/chat']) {
    expect(await mountAt(path), path).toBe(path !== '/chat');
    cleanup();
  }
});

it('leaves the bottom bar in the page theme', async () => {
  document.documentElement.dataset.kit = '';
  await mountAt('/memory');
  expect(document.querySelector('[data-shell="bottom-bar"]')!.getAttribute('data-theme')).toBeNull();
});
