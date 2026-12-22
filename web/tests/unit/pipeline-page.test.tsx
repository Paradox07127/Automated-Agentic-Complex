import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { Belt } from '../../src/pages/pipeline/Belt';
import { useInterp } from '../../src/pages/pipeline/data';
import { InterpView } from '../../src/pages/pipeline/InterpView';
import { PipelineView } from '../../src/pages/pipeline/Page';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsOn();
});
afterEach(() => {
  pluginsReset();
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

const sec = (ms: number) => ms / 1000;
/** A /memory/runs row `i` minutes before the demo's now. */
const listRow = (i: number, purpose: string, state = 'completed') => ({
  run_id: `list-${i}`, backend: 'codex', model: 'm', character_id: 'c', started_at: sec(NOW) - 60 * (i + 1), finished_at: sec(NOW) - 60 * (i + 1) + 5,
  state, prompt_version: `${purpose}-v2`, redacted_reason: null,
});
/** A /summary/runs row `min` minutes before the demo's now. */
const sumRow = (id: string, kind: string, outcome: string, min: number) => ({
  run_id: id, kind, started_at: new Date(NOW - min * 60_000).toISOString(), span_start: null, span_end: null, outcome, error: null, attempt: 1,
  duration_ms: outcome === 'running' ? 0 : 4000, backend: 'codex', model: 'm', episode_id: null, reasons: [],
});

/** The fake agentd with /memory/runs answering the newest `limit` rows of `list` (and `paused`), memory_extract /summary/runs answering `extracts`, and run details from `detail`. */
function serve(list: unknown[], extracts: unknown[], { paused = null as string | null, detail = (id: string): { status: number; body: unknown } => ({ status: 200, body: { run_id: id, backend: 'codex', model: 'm', started_at: 0, finished_at: 1, state: 'committed', prompt_version: 'memory_extract-v2', redacted_reason: null, detail: null, events: [] } }) } = {}) {
  const real = getBridge().agentd.request.bind(getBridge().agentd);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) => {
    if (method === 'GET' && path.startsWith('/memory/runs?')) return { status: 200, body: { runs: list.slice(0, Number(new URLSearchParams(path.split('?')[1]).get('limit'))), paused } };
    if (method === 'GET' && path.startsWith('/memory/runs/')) return detail(decodeURIComponent(path.slice('/memory/runs/'.length)));
    if (method === 'GET' && path.startsWith('/summary/runs?') && path.includes('memory_extract')) return { status: 200, body: { date: '', runs: extracts } };
    return real(method as 'GET', path, body);
  }) as Request);
}

describe('理解 records', () => {
  it('a running or interrupted run is not 完成 and its 0 ms stays out of the median', () => {
    const run = (id: string, outcome: string, durationMs: number) => ({ id, kind: 'observation_interpret', at: NOW - 60_000, span: null, outcome, error: null, attempt: 1, durationMs, backend: 'codex', model: 'm', episodeId: null, piece: null });
    const none = () => {};
    render(
      <InterpView runs={[run('a', 'running', 0), run('b', 'completed', 2000), run('c', 'interrupted', 0)]} now={null} guess={null} taskUnread={false} selected={null} onSelect={none} onEpisode={none} onCorrect={none} onReject={none} onClear={none} />,
    );
    expect(screen.getAllByText('完成')).toHaveLength(1);
    expect(screen.getByText('进行中')).toBeTruthy();
    expect(screen.getAllByText('已中断').length).toBeGreaterThan(0);
    expect(screen.getByText('2.0')).toBeTruthy();
  });
});

const memCard = () => document.querySelector<HTMLElement>('[data-k="mem"]');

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

  it('a failed batch pushed out of the newest runs by chat and interpretation runs still shows 整理 as failed', async () => {
    serve(
      Array.from({ length: 12 }, (_, i) => listRow(i, i % 2 ? 'conversation' : 'observation_interpret')),
      [sumRow('extract-old', 'memory_extract', 'failed', 40)],
    );
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('整理失败'), T);
  });

  it('with the default plug-ins (每日简报 off), a failed batch behind 12 chat runs still shows 整理 as failed and counts as today’s batch', async () => {
    pluginsReset();
    serve([...Array.from({ length: 12 }, (_, i) => listRow(i, 'conversation')), listRow(12, 'memory_extract', 'failed')], []);
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('整理失败'), T);
    expect(memCard()?.querySelector('b.num')?.textContent).toBe('1');
  });

  it('counts only today’s consolidation batches, not interpretation runs, as 今日整理批次', async () => {
    serve(Array.from({ length: 12 }, (_, i) => listRow(i, 'observation_interpret')), [sumRow('extract-a', 'memory_extract', 'committed', 30)]);
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.querySelector('b.num')?.textContent).toBe('1'), T);
  });

  it('a daily usage cap holding back consolidation is not 空闲 nor 全线正常', async () => {
    serve([listRow(0, 'memory_extract', 'committed')], [sumRow('list-0', 'memory_extract', 'committed', 1)], { paused: 'usage_cap' });
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('今日整理额度已用完'), T);
    expect(screen.queryByText('全线正常')).toBeNull();
  });

  it('a failed /task-understanding read says the task could not be read, not that there is none', async () => {
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      method === 'GET' && path.startsWith('/task-understanding') ? { status: 500, body: null } : real(method as 'GET', path, body)) as Request);
    mountAt(PipelineView, '&station=interp');
    await screen.findByText('当前任务读取失败，30 秒内会自动重读', undefined, T);
    expect(screen.queryByText('无活跃推断')).toBeNull();
  });

  it('re-reads today’s interpretation runs and the task guess while the tab stays open, as no event marks them', async () => {
    const client = createQueryClient();
    mountAt(PipelineView, '', client);
    const poll = (k: string) => (client.getQueryCache().findAll({ predicate: (q) => q.queryKey.includes(k) })[0]?.options as { refetchInterval?: unknown } | undefined)?.refetchInterval;
    await waitFor(() => {
      expect(poll('interp')).toBe(30_000);
      expect(poll('task')).toBe(30_000);
    }, T);
  });

  it('a poll of the interpretation runs that brings nothing new does not draw the page again', async () => {
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    const req = vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      path.includes('observation_interpret')
        ? new Promise<{ status: number; body: unknown }>((r) => setTimeout(() => r({ status: 200, body: { date: '', runs: [sumRow('i1', 'observation_interpret', 'completed', 5)] } }), 10))
        : real(method as 'GET', path, body)) as Request);
    const client = createQueryClient();
    let draws = 0;
    const { result } = renderHook(() => (draws++, useInterp(true, '2026-01-01')), { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
    await waitFor(() => expect(result.current.data).toHaveLength(1), T);
    const [data, before] = [result.current.data, draws];
    await act(() => client.refetchQueries({ queryKey: ['pipeline', 'interp'] }));
    expect(req.mock.calls.filter(([, p]) => String(p).includes('observation_interpret'))).toHaveLength(2);
    expect(draws).toBe(before);
    expect(result.current.data).toBe(data);
  });

  it('with 轻量 AI off, 整理 says its plug-in is off and reads no runs agentd would refuse', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    const req = vi.spyOn(getBridge().agentd, 'request');
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('插件已关闭'), T);
    expect(memCard()?.textContent).toContain('AI 对话');
    expect(req.mock.calls.filter(([m, p]) => m === 'GET' && String(p).startsWith('/memory/runs'))).toEqual([]);
  });

  it('理解 follows 屏幕感知: with 每日简报 off it is not paused and its detail names 每日简报 as what its records need', async () => {
    setPlugins({ [pluginKey('screen_awareness')]: true, [pluginKey('daily_brief')]: false });
    mountAt(PipelineView, '&station=interp');
    const card = () => document.querySelector<HTMLElement>('[data-k="interp"]');
    await screen.findByText(/每日简报/, { selector: '[data-station="interp"] *' }, T);
    expect(card()?.textContent).not.toContain('插件已关闭');
    expect(card()?.textContent).not.toContain('已暂停');
    expect(document.querySelector('[data-station="interp"]')?.textContent).not.toContain('不在运行');
  });

  it('with 屏幕感知 off, 理解 says that plug-in is off by name', async () => {
    setPlugins({ [pluginKey('screen_awareness')]: false, [pluginKey('daily_brief')]: true });
    mountAt(PipelineView, '&station=interp');
    await waitFor(() => expect(document.querySelector('[data-k="interp"]')?.textContent).toContain('屏幕感知'), T);
    expect(document.querySelector('[data-station="interp"]')?.textContent).toContain('屏幕感知');
  });

  it('the run record names its purpose as the 整理记录 row does', async () => {
    mountAt(PipelineView, '&run=mrun-01');
    const sheet = await screen.findByRole('dialog', { name: '生成记录' }, T);
    await waitFor(() => expect(sheet.textContent).toContain('用途对话中'), T);
  });

  it('the screenshots left over 24 hours leave out the ones reserved and still in flight', async () => {
    mountAt(PipelineView, '&station=obs');
    const label = await screen.findByText('24 小时内剩余截图额度', undefined, T);
    // The demo's budget: 37 sent and 1 reserved of 200.
    expect(label.parentElement?.textContent).toBe('16224 小时内剩余截图额度');
  });

  it('a failed batch says its reason in words, never its raw reason code, in the row, the alert and the record', async () => {
    const reason = { list_0: 'timeout', list_1: 'mystery_fault' } as Record<string, string>;
    serve([listRow(0, 'memory_extract', 'failed'), listRow(1, 'memory_extract', 'failed')], [sumRow('list-0', 'memory_extract', 'failed', 1), sumRow('list-1', 'memory_extract', 'failed', 2)], {
      detail: (id) => ({ status: 200, body: { run_id: id, backend: 'codex', model: 'm', started_at: 0, finished_at: 1, state: 'failed', prompt_version: 'memory_extract-v2', redacted_reason: null, detail: null, events: [{ seq: 1, at: 0, event: 'failed', reason: reason[id.replace('-', '_')] }] } }),
    });
    mountAt(PipelineView, '&station=mem&run=list-1');
    const table = await screen.findByRole('group', { name: '整理记录' }, T);
    await waitFor(() => expect(table.textContent).toContain('这次请求等了太久仍无响应，已经超时'), T);
    expect(table.textContent).toContain('原因未知，可在详情里复制原始记录');
    const sheet = await screen.findByRole('dialog', { name: '生成记录' }, T);
    await waitFor(() => expect(sheet.textContent).toContain('原因未知'), T);
    expect(document.body.textContent).toContain('整理失败：这次请求等了太久仍无响应，已经超时');
    expect(document.body.textContent).not.toMatch(/timeout|mystery_fault/);
  });

  it('a station whose read failed says why under 无法读取…, beside 重试', async () => {
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      method === 'GET' && path.startsWith('/diag/state') ? { status: 500, body: null } : real(method as 'GET', path, body)) as Request);
    mountAt(PipelineView, '&station=obs');
    const detail = await screen.findByText('无法读取观察状态', undefined, T);
    const bar = detail.closest('[role="alert"], [role="status"]') ?? detail.parentElement!.parentElement!;
    expect(bar.textContent).toContain('后台服务处理出错（500）');
  });

  it('with agentd down, says nothing could be read before any read came back, and that the data is cached after', async () => {
    const real = getBridge().agentd.request.bind(getBridge().agentd);
    let down = true;
    vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (method: string, path: string, body?: unknown) =>
      down ? { status: 0, body: null, error: { code: 'offline', detail: 'connection refused' } } : real(method as 'GET', path, body)) as Request);
    const client = createQueryClient();
    mountAt(PipelineView, '', client);
    const bar = () => screen.getByText(/^后台服务未运行，管线页面/).textContent;
    await waitFor(() => expect(bar()).toBe('后台服务未运行，管线页面读不到任何数据。请点「重试」，仍不行请重启应用'), T);
    cleanup();
    down = false;
    const warm = createQueryClient();
    mountAt(PipelineView, '', warm);
    await waitFor(() => expect(document.querySelector('[data-k="obs"]')?.textContent).not.toMatch(/读取中/), T);
    down = true;
    await act(async () => void (await warm.refetchQueries()));
    await waitFor(() => expect(bar()).toContain('显示的是断开前的缓存数据'), T);
  });

  it('a batch whose record cannot be read says so instead of writing 0', async () => {
    serve([listRow(0, 'memory_extract', 'committed')], [sumRow('list-0', 'memory_extract', 'committed', 1)], { detail: () => ({ status: 500, body: null }) });
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('写入数读取失败'), T);
    expect(memCard()?.textContent).not.toMatch(/写入 0 条/);
  });
});

describe('传送带', () => {
  it('holds its marching arrows while the window has no focus, and runs them again with it', () => {
    const css = readFileSync(join(process.cwd(), 'src/pages/pipeline/Belt.module.css'), 'utf8');
    expect(css).toMatch(/\.belt\[data-hidden\] \.arrows \{\s*animation-play-state: paused;/);
    const focus = (focused: boolean) => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(focused);
      act(() => void window.dispatchEvent(new Event(focused ? 'focus' : 'blur')));
    };
    focus(true);
    const { container } = render(<Belt flow tone={null} />);
    const belt = container.querySelector('[data-flow]')!;
    expect(belt.hasAttribute('data-hidden')).toBe(false);
    focus(false);
    expect(belt.hasAttribute('data-hidden')).toBe(true);
    focus(true);
    expect(belt.hasAttribute('data-hidden')).toBe(false);
  });
});
