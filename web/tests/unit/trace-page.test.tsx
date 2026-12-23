import { createRef } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { demoTraceEvents } from '../../src/bridge/fake/traceEvents';
import { createQueryClient } from '../../src/data/queryClient';
import { isoToMs } from '../../src/domain';
import type { WireRunItem, WireTraceTurn } from '../../src/domain/wire';
import { TRACE_TURNS } from '../../src/mock/diag';
import type { MockRoute } from '../../src/mock/types';
import { DiagPage } from '../../src/pages/diag/Page';
import { causesOf, effectsOf, type LaneEvent, walkOf } from '../../src/pages/trace/lanes';
import { DEFAULT_LEVELS, LogView } from '../../src/pages/trace/LogView';
import { buildTurn } from '../../src/pages/trace/steps';
import { TurnDetail } from '../../src/pages/trace/TurnDetail';
import type { Seq } from '../../src/pages/trace/useLogs';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

function mount(search: string, ...routes: MockRoute[]) {
  if (routes.length) window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes });
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?${search.includes('still=0') ? '' : 'still=1'}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it('under 1200 px picking a turn opens its detail in a drawer, and Esc closes it with the row still picked', async () => {
  stubMatchMedia(new Set(['(max-width: 1199px)']));
  mount('&tab=turns&demo=full');
  const list = await screen.findByRole('listbox', { name: '近 24 小时的轮次' });
  const row = (await within(list).findAllByRole('option'))[1]!;
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(row);
  expect(within(await screen.findByRole('dialog')).getByRole('region', { name: '本轮详情' })).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(row.getAttribute('aria-selected')).toBe('true');
});

it('/trace?turn=<trace_id> outside the recent list reads that turn by its trace id', async () => {
  const old = TRACE_TURNS.find((r) => isoToMs(r.started_at) < Date.now() - 2 * 86_400_000)!;
  // The store knows this turn only by its trace id: by turn_id it finds nothing.
  const route: MockRoute = { method: 'GET', path: '/trace/turns', handler: ({ query }) => ({ status: 200, body: { turns: query.get('trace_id') === old.trace_id ? [{ ...old, turn_id: 'turn-old' }] : [] } }) };
  mount(`&tab=turns&turn=${old.trace_id}`, route);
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

it('事件线 reads the last hour and follows the cursor to the end', async () => {
  // With a shell bridge the app clock is the wall clock.
  const all = demoTraceEvents(Date.now());
  mount('&tab=lanes', { method: 'GET', path: '/trace/events', handler: ({ query }) => ({ status: 200, body: query.get('cursor') == null ? { events: all.slice(0, 30), cursor: 'p2' } : { events: all.slice(30), cursor: null } }) });
  await screen.findByRole('group', { name: '注意力' });
  // A mark from the first page and one from the second are both drawn.
  expect(within(screen.getByRole('group', { name: '粗判' })).getAllByRole('button').length).toBeGreaterThan(0);
  expect(within(screen.getByRole('group', { name: '注意力' })).getByRole('button', { name: /side → left$/ })).toBeTruthy();
});

it('the causation walk stops at an event outside the stretch and at a loop', () => {
  const a: LaneEvent = { event_id: 'a', trace_id: 't', causation_id: 'b', kind: 'motion.chosen', status: 'ok', producer: 'agentd', t_wall: '2026-11-22T10:00:00-05:00', attrs: {} };
  const b: LaneEvent = { ...a, event_id: 'b', causation_id: 'a' };
  const lone: LaneEvent = { ...a, event_id: 'c', causation_id: 'gone' };
  const loop = walkOf([a, b, lone]);
  expect(causesOf(loop, 'a').map((e) => e.event_id)).toEqual(['b']);
  expect(effectsOf(loop, 'a').map((e) => e.event_id)).toEqual(['b']);
  expect(causesOf(loop, 'c')).toEqual([]);
});

const ROW: WireTraceTurn = { trace_id: 't1', turn_id: 'u1', source: 'text', head: null, len: 4, producers: ['agentd'], started_at: '2026-11-24T10:00:00.000Z',
  result: 'failed', duration_ms: 900, provider: null, account_label: null, model: null, error_code: null, turn_state: null, turn_outcome: null, conversation_id: null };
const event = (seq: number, kind: string, attrs: Record<string, unknown>) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
  causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq, kind, status: 'ok', t_wall: `2026-11-24T10:00:00.${seq}00Z`, attrs });

it('复制 JSON keeps no text: every {len, head} head is blank and error_message is gone', () => {
  const events = [
    { ...event(1, 'input.received', { source: 'text', text: { len: 4, head: '你好世界' } }), text: { text: '你好世界' } },
    event(2, 'context.assembled', { items: [{ type: 'note', note: { len: 3, head: '小纸条' } }] }),
    event(3, 'turn.settled', { error_code: 'kernel_failed', error_message: '密钥过期了' }),
  ];
  const onCopy = vi.fn();
  render(
    <TurnDetail row={ROW} no={1} turn={buildTurn({ row: ROW, events })} st="ok" emptyText="" convTitle={null} related={[]} onRetry={() => {}} onOpenChat={null} onLogs={() => {}} onCopy={onCopy} />,
  );
  fireEvent.click(screen.getByRole('button', { name: '复制 JSON' }));
  const json = onCopy.mock.calls[0]![0] as string;
  for (const gone of ['你好世界', '小纸条', '密钥过期了', 'error_message']) expect(json).not.toContain(gone);
  expect(json).toContain('kernel_failed');
});

it('says who answered an approval: files the user dropped are not an answer in a dialog', () => {
  const via = (by: string) => {
    const ask = buildTurn({ row: ROW, events: [event(1, 'approval.decided', { request_id: 'q1', tool: 'Read', decision: 'allow', by })] }).steps.find((s) => s.icon === 'shield')!;
    return ask.kv.find(([k]) => k === '操作来源')![1].map((p) => p.t).join('');
  };
  expect(via('drop_scope')).toBe('按用户拖入的文件自动判定，没有询问用户');
  expect(via('native')).toBe('用户通过系统弹窗操作');
});

it('claims a screenshot only when the screen was read', () => {
  const ctx = (state: string) => {
    const events = [event(1, 'observation.requested', { request_id: 'r1', mode: 'image' }), event(2, 'observation.settled', { request_id: 'r1', state })];
    return buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'ctx')!.sum.map((p) => p.t).join('');
  };
  expect(ctx('ready')).toContain('含截图');
  expect(ctx('failed')).toBe('没有读到屏幕');
});

it('two calls of one tool keep their own outputs though the ledger lacks the first', () => {
  const tool = (seq: number, kind: string, call_id: string) => event(seq, kind, { tool: 'Read', call_id, ...(kind === 'tool.settled' ? { outcome: 'completed', error_code: null } : {}) });
  const events = [tool(1, 'tool.started', 'c1'), tool(2, 'tool.settled', 'c1'), tool(3, 'tool.started', 'c2'), tool(4, 'tool.settled', 'c2')];
  const items = [{ item_id: 'c2', kind: 'tool_call', name: 'Read', summary: 'b.txt' }, { item_id: 'r2', kind: 'tool_result', parent_item_id: 'c2', text: '第二个' }] as unknown as WireRunItem[];
  const outs = buildTurn({ row: ROW, events, items }).steps.filter((s) => s.icon === 'tool').map((s) => [s.id, s.raw?.lines]);
  expect(outs).toEqual([['tool-c1', undefined], ['tool-c2', ['第二个']]]);
});

it('查看日志 lists a line written after the turns page read the logs', async () => {
  mount('&tab=turns&still=0');
  const go = await screen.findByRole('button', { name: '查看日志' });
  const logs = getBridge().logs;
  const real = logs.read.bind(logs);
  const reads = vi.spyOn(logs, 'read');
  await screen.findByRole('region', { name: '执行轨迹' });
  await act(async () => {});
  const row = TRACE_TURNS.find((r) => r.turn_id === document.querySelector('[data-turn][aria-selected="true"]')!.getAttribute('data-turn'))!;
  let sent = false;
  reads.mockImplementation(async (q) => {
    const r = await real(q);
    if (!q.after || sent) return r;
    sent = true;
    return { ...r, lines: [...r.lines, { source: 'agentd', off: 9_999_999, at: isoToMs(row.started_at) + 1, level: 'info', text: 'written later', more: [], turn: null }] };
  });
  fireEvent.click(go);
  expect(await screen.findByText('written later', {}, { timeout: 3000 })).toBeTruthy();
});

it('日志: Windows lists no 动作 source, which nothing writes there', async () => {
  for (const platform of ['mac', 'windows'] as const) {
    window.agenticComplex = { ...createFakeBridge({ surface: 'main', still: true }), platform };
    mount('&tab=logs');
    const rail = await screen.findByRole('complementary', { name: '来源' });
    await waitFor(() => expect(rail.textContent).toContain('avatar.log'));
    expect(rail.textContent!.includes('motion.jsonl')).toBe(platform === 'mac');
    cleanup();
  }
});

it('日志 picks every line a folded row holds, so a copy leaves none out', () => {
  const line = (seq: number, text: string): Seq => ({ source: 'agentd', off: seq, at: Date.UTC(2026, 10, 23, 4, 0, seq), level: 'info', text, more: [], turn: null, seq, key: `k${seq}` });
  const logs = { status: 'ok' as const, error: null, sources: [{ id: 'agentd' as const, file: 'agentd.log', bytes: 100, mtime: null, exists: true }], dirs: null, lines: [line(1, 'boom'), line(2, 'same'), line(3, 'same')],
    last: 3, truncated: new Set<never>(), retry: () => {} };
  const onSelect = vi.fn();
  render(<LogView logs={logs} f={{ on: null, levels: DEFAULT_LEVELS, q: '', win: null, follow: true, pausedAt: 0 }} sel={new Set()} now={0} searchRef={createRef()} turnNo={() => null} onF={() => {}} onSelect={onSelect} onTurn={() => {}} onCopy={() => {}} />);
  fireEvent.mouseDown(screen.getByText('same'));
  expect(onSelect).toHaveBeenCalledWith(['k2', 'k3'], false);
});
