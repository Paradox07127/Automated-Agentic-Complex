import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { PipelineView } from '../../src/pages/pipeline/Page';

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.location.hash = '';
});

function mountAt(component: RouteComponent, search = '', client = createQueryClient()) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

type Request = ReturnType<typeof getBridge>['agentd']['request'];

const T = { timeout: 3000 };

describe('管线页签', () => {
  it('a batch whose detail was redacted meanwhile no longer shows what it wrote', async () => {
    const client = createQueryClient();
    mountAt(PipelineView, '', client);
    const table = await screen.findByRole('group', { name: '整理记录' }, T);
    await waitFor(() => expect(table.textContent).toMatch(/\+\d+新增/), T);
    cleanup();
    let redacted = 0;
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) => {
      const r = await real(method as 'GET', path, body);
      if (method !== 'GET' || !path.startsWith('/memory/runs')) return r;
      const b = r.body as { runs?: Array<Record<string, unknown>> } & Record<string, unknown>;
      if (b.runs) return { ...r, body: { runs: b.runs.map((x) => ({ ...x, redacted_reason: 'memory_changed' })) } };
      redacted += 1;
      return { ...r, body: { ...b, detail: null, redacted_reason: 'memory_changed' } };
    }) as Request);
    mountAt(PipelineView, '', client);
    const again = await screen.findByRole('group', { name: '整理记录' }, T);
    await waitFor(() => {
      expect(again.textContent).not.toMatch(/\+\d+新增/);
      expect(redacted).toBeGreaterThan(0);
    }, T);
  });
});
