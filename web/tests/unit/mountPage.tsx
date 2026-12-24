import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { render } from '@testing-library/react';
import { createQueryClient } from '../../src/data/queryClient';
import { PageReads } from '../../src/features/fix';
import { ToastHost } from '../../src/shell/toast';

/** Draws a page at `url` under a router of its own, with what the shell says of its reads above it (`page`: its id there) and the shell's notices over it when `toasts`. */
export function mountPage(Page: RouteComponent, url = '/?still=1', { client = createQueryClient(), toasts = false, page = undefined as string | undefined } = {}) {
  const router = createRouter({ routeTree: createRootRoute({ component: () => <PageReads page={page}><Page /></PageReads> }), history: createMemoryHistory({ initialEntries: [url] }) });
  const ui = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      {toasts && <ToastHost />}
    </QueryClientProvider>,
  );
  return { ...ui, router };
}
