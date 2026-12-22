import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoTraceEvents } from '../../src/bridge/fake/traceEvents';
import type { StreamEvent } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { isoToMs } from '../../src/domain';
import { TRACE_TURNS } from '../../src/mock/diag';
import { DiagPage } from '../../src/pages/diag/Page';
import { ToastHost } from '../../src/shell/toast';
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
    // Not in the list, so its number is unknown: no 第 0 轮 anywhere.
    expect(detail.textContent).not.toMatch(/TURN000|-0000/);
    expect(document.body.textContent).not.toContain('第 0 轮');
    fireEvent.click(screen.getByRole('button', { name: '查看日志' }));
    const around = await screen.findByRole('button', { name: /前后/ });
    expect(around.textContent).toBe('仅显示该轮前后');
  });

  it('when the turn list could not be read, the detail says why and its 重试 reads the list again', async () => {
    let lists = 0;
    const route = { method: 'GET' as const, path: '/trace/turns', handler: ({ query }: { query: URLSearchParams }) => {
      if (query.get('turn_id') != null || query.get('trace_id') != null) return { status: 200, body: { turns: [] } };
      lists += 1;
      return { status: 503, body: { error: 'store_unavailable' } };
    } };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [route] });
    mount(DiagPage, '');
    const detail = await screen.findByRole('region', { name: '本轮详情' });
    const retry = await within(detail).findByRole('button', { name: '重试' });
    expect(detail.textContent).toContain('无法读取该轮次');
    expect(detail.textContent).toContain('后台服务该模块暂不可用');
    expect(lists).toBe(1);
    fireEvent.click(retry);
    await waitFor(() => expect(lists).toBe(2));
  });

  it('事件线 reads its events again when the diag stream brings a new one', async () => {
    let push: (e: StreamEvent) => void = () => {};
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [] });
    const request = vi.spyOn(fake.agentd, 'request');
    window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
    mount(DiagPage, '&tab=lanes');
    const reads = () => request.mock.calls.filter(([, p]) => p.startsWith('/trace/events')).length;
    await waitFor(() => expect(reads()).toBe(1));
    const item = { event_id: 'e1', trace_id: 'tr-new', turn_id: 'turn-new', kind: 'tool.started', producer: 'agentd', status: 'ok', duration_ms: null, at: new Date().toISOString(), attrs: {} };
    act(() => push({ event: 'trace', id: 'b-1', data: JSON.stringify(item) } as StreamEvent));
    await waitFor(() => expect(reads()).toBe(2));
  });

  it('事件线 reads once more when an event came while a read was under way', async () => {
    let push: (e: StreamEvent) => void = () => {};
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [] });
    const real = fake.agentd.request.bind(fake.agentd);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const request = vi.spyOn(fake.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      if (path.startsWith('/trace/events') && request.mock.calls.filter(([, p]) => p.startsWith('/trace/events')).length === 2) await gate;
      return real(method, path, body, headers);
    });
    window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
    mount(DiagPage, '&tab=lanes');
    const reads = () => request.mock.calls.filter(([, p]) => p.startsWith('/trace/events')).length;
    await waitFor(() => expect(reads()).toBe(1));
    const item = (id: string) => ({ event_id: id, trace_id: 'tr-new', turn_id: 'turn-new', kind: 'tool.started', producer: 'agentd', status: 'ok', duration_ms: null, at: new Date().toISOString(), attrs: {} });
    act(() => push({ event: 'trace', id: 'b-1', data: JSON.stringify(item('e1')) } as StreamEvent));
    await waitFor(() => expect(reads()).toBe(2));
    // Read 2's window was fixed before e2 came.
    act(() => push({ event: 'trace', id: 'b-2', data: JSON.stringify(item('e2')) } as StreamEvent));
    release();
    await waitFor(() => expect(reads()).toBe(3));
  });

  it('事件线 read again with nothing new leaves its marks where they were', async () => {
    let push: (e: StreamEvent) => void = () => {};
    const stretch = demoTraceEvents(Date.now());
    const route = { method: 'GET' as const, path: '/trace/events', handler: () => ({ status: 200, body: { events: stretch, cursor: null } }) };
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [route] });
    const request = vi.spyOn(fake.agentd, 'request');
    window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
    mount(DiagPage, '&tab=lanes');
    const reads = () => request.mock.calls.filter(([, p]) => p.startsWith('/trace/events')).length;
    await waitFor(() => expect(document.querySelectorAll('[data-id]').length).toBeGreaterThan(0));
    const lefts = () => [...document.querySelectorAll<HTMLElement>('[data-id]')].map((m) => m.style.left);
    const before = lefts();
    const item = { event_id: 'e1', trace_id: 'tr-new', turn_id: 'turn-new', kind: 'tool.started', producer: 'agentd', status: 'ok', duration_ms: null, at: new Date().toISOString(), attrs: {} };
    act(() => push({ event: 'trace', id: 'b-1', data: JSON.stringify(item) } as StreamEvent));
    await waitFor(() => expect(reads()).toBe(2));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(lefts()).toEqual(before);
  });

  it('日志: a copy or 在 Finder 中显示 the shell refused says why and what to do instead', async () => {
    const refused = () => Promise.reject(Object.assign(new Error('not_implemented'), { code: 'not_implemented' }));
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [] });
    window.agenticComplex = { ...fake, platform: 'mac', clipboard: { ...fake.clipboard, writeText: refused }, app: { ...fake.app, action: refused } };
    mount(DiagPage, '&tab=logs');
    render(<ToastHost />);
    fireEvent.click(await screen.findByRole('button', { name: '复制 目录' }));
    expect(await screen.findByText('复制失败：当前版本暂不支持。可以手动选中文字后复制。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '在 Finder 中显示' }));
    expect(await screen.findByText('没能在 Finder 中显示日志：当前版本暂不支持。可以复制侧栏「目录」的路径，自己打开。')).toBeTruthy();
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
