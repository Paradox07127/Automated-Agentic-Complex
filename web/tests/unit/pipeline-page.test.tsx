import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW } from '../../src/mock/fixtures';
import { digestOf } from '../../src/pages/pipeline/data';
import { PipelineView } from '../../src/pages/pipeline/Page';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, setPlugins } from './plugins';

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

  it('with the default plug-ins (每日简报 off), a failed batch behind 12 chat runs still shows 整理 as failed and counts as today’s batch', async () => {
    pluginsReset();
    serve([...Array.from({ length: 12 }, (_, i) => listRow(i, 'conversation')), listRow(12, 'memory_extract', 'failed')], []);
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('整理失败'), T);
    expect(memCard()?.querySelector('b.num')?.textContent).toBe('1');
  });

  it('a daily usage cap holding back consolidation is not 空闲 nor 全线正常', async () => {
    serve([listRow(0, 'memory_extract', 'committed')], [sumRow('list-0', 'memory_extract', 'committed', 1)], { paused: 'usage_cap' });
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('今日整理额度已用完'), T);
    expect(screen.queryByText('全线正常')).toBeNull();
  });

  it('with 轻量 AI off, 整理 says its plug-in is off and reads no runs agentd would refuse', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    const req = vi.spyOn(getBridge().agentd, 'request');
    mountAt(PipelineView);
    await waitFor(() => expect(memCard()?.textContent).toContain('插件已关闭'), T);
    expect(memCard()?.textContent).toContain('AI 对话');
    expect(req.mock.calls.filter(([m, p]) => m === 'GET' && String(p).startsWith('/memory/runs'))).toEqual([]);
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

it('what a batch wrote: each change from its receipt; an unchanged or rejected proposal wrote nothing', () => {
  const run = { run_id: 'r', backend: 'codex', model: 'm', character_id: null, started_at: 0, finished_at: 1, state: 'committed', prompt_version: 'memory_extract-v2', redacted_reason: null, events: [] };
  const proposals = [
    { proposal: { operation: 'add', text: '已经记得的' }, receipt: { outcome: 'unchanged', fact_id: 'f1' } },
    { proposal: { operation: 'add', text: '新的' }, receipt: { outcome: 'stored', fact_id: 'f2' } },
    { proposal: { operation: 'add', text: '待定的' }, receipt: { outcome: 'candidate', fact_id: 'f3' } },
    { proposal: { operation: 'correct', text: '改后', target_quote: '改前' }, receipt: { outcome: 'corrected', fact_id: 'f4' } },
    { proposal: { operation: 'forget', target_quote: '忘掉的' }, receipt: { outcome: 'forgotten', fact_id: 'f5' } },
    { proposal: { operation: 'add', text: '被拒的' }, receipt: { outcome: 'rejected', error: { code: 'x' } } },
  ];
  expect(digestOf({ ...run, detail: { user_input: '', request: '', request_truncated: false, proposals } }).changes).toEqual([
    { op: 'add', text: '新的', cand: false },
    { op: 'add', text: '待定的', cand: true },
    { op: 'upd', text: '改后', was: '改前', cand: false },
    { op: 'del', text: '忘掉的', cand: false },
  ]);
});
