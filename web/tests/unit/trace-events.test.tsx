// `GET /trace/events` through the bridge, and the 动作线 tab reading its stretch from it page after page.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoTraceEvents } from '../../src/bridge/fake/traceEvents';
import { createQueryClient } from '../../src/data/queryClient';
import { isoToMs } from '../../src/domain';
import type { MockHandler } from '../../src/mock/types';
import { DiagPage } from '../../src/pages/diag/Page';

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.agenticComplex;
});

function mount(handler: MockHandler) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [{ method: 'GET', path: '/trace/events', handler }] });
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&tab=lanes'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('运行记录 动作线 reads /trace/events', () => {
  it('reads the last hour and follows the cursor to the end', async () => {
    // With a shell bridge the app clock is the wall clock.
    const all = demoTraceEvents(Date.now());
    const asked: URLSearchParams[] = [];
    mount(({ query }) => {
      asked.push(query);
      return { status: 200, body: query.get('cursor') == null ? { events: all.slice(0, 30), cursor: 'p2' } : { events: all.slice(30), cursor: null } };
    });
    const board = await screen.findByRole('region', { name: '事件线' });
    await within(board).findByRole('group', { name: '注意力' });
    expect(asked.map((q) => q.get('cursor'))).toEqual([null, 'p2']);
    const [since, until] = [asked[0]!.get('since')!, asked[0]!.get('until')!];
    expect(isoToMs(until) - isoToMs(since)).toBe(60 * 60_000);
    expect(Math.abs(isoToMs(until) - Date.now())).toBeLessThan(60_000);
    // A mark from the first page and one from the second are both drawn.
    expect(within(screen.getByRole('group', { name: '粗判' })).getAllByRole('button').length).toBeGreaterThan(0);
    expect(within(screen.getByRole('group', { name: '注意力' })).getByRole('button', { name: /side → left$/ })).toBeTruthy();
  });

  it('says it cannot read when agentd refuses', async () => {
    mount(() => ({ status: 503, body: { error: 'no_trace' } }));
    expect(await screen.findByText('无法读取该时段的事件')).toBeTruthy();
    expect(screen.getAllByRole('status').map((s) => s.textContent)).toContain('读取失败');
  });
});
