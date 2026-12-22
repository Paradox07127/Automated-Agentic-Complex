import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { isoToMs } from '../../src/domain';
import { TRACE_TURNS } from '../../src/mock/diag';
import { DiagPage } from '../../src/pages/diag/Page';
import { pluginsOn, pluginsReset } from './plugins';

// Every plug-in on, so the page reads and shows what its plug-ins add.
beforeEach(() => pluginsOn());
afterEach(() => pluginsReset());

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete window.agenticComplex;
});

function mount(component: RouteComponent, search: string) {
  const root = createRootRoute({ component });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${/tab=/.test(search) ? '' : '&tab=turns'}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe(' 运行记录 page', () => {
  it('/trace?turn=<trace_id> outside the recent list reads that turn by its trace id', async () => {
    const old = TRACE_TURNS.find((r) => isoToMs(r.started_at) < Date.now() - 2 * 86_400_000)!;
    // The store knows this turn only by its trace id: by turn_id it finds nothing.
    const route = { method: 'GET' as const, path: '/trace/turns', handler: ({ query }: { query: URLSearchParams }) => ({ status: 200, body: { turns: query.get('trace_id') === old.trace_id ? [{ ...old, turn_id: 'turn-old' }] : [] } }) };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [route] });
    mount(DiagPage, `&turn=${old.trace_id}`);
    const detail = await screen.findByRole('region', { name: '本轮详情' });
    expect(await within(detail).findByRole('region', { name: '执行轨迹' })).toBeTruthy();
    expect(detail.textContent).toContain(`trace ${old.trace_id.slice(0, 8)}`);
  });

  it('日志: Windows lists no 动作 source, which nothing writes there', async () => {
    for (const platform of ['mac', 'windows'] as const) {
      window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true, routes: [] }), platform };
      mount(DiagPage, '&tab=logs');
      const rail = await screen.findByRole('complementary', { name: '来源' });
      await waitFor(() => expect(rail.textContent).toContain('avatar.log'));
      expect(rail.textContent!.includes('motion.jsonl')).toBe(platform === 'mac');
      cleanup();
    }
  });

  it('日志: lines from the bridge with debug off by default; 看日志 on a turn narrows to its time', async () => {
    mount(DiagPage, '&tab=logs');
    const log = await screen.findByRole('log', { name: '日志行' });
    await waitFor(() => expect(log.textContent).toContain('ritual settle failed'));
    expect(log.textContent).not.toContain('fps=60');
    fireEvent.click(screen.getByRole('button', { name: '级别 3/4' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '调试' }));
    await waitFor(() => expect(log.textContent).toContain('fps=60'));
    // The tabs go through the app's navigation; open 对话轮次 by its URL instead.
    cleanup();
    const turns = mount(DiagPage, '&tab=turns');
    await screen.findByRole('region', { name: '执行轨迹' });
    fireEvent.click(screen.getByRole('button', { name: '查看日志' }));
    await waitFor(() => expect(turns.state.location.search).toMatchObject({ tab: 'logs' }));
    expect(await screen.findByRole('button', { name: /^仅显示第 \d+ 轮前后/ })).toBeTruthy();
  });
});
