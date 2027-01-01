import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { isoToMs } from '../../src/domain';
import type { WireRunItem, WireTraceTurn } from '../../src/domain/wire';
import { TRACE_TURNS } from '../../src/mock/diag';
import type { MockRoute } from '../../src/mock/types';
import { DiagPage } from '../../src/pages/diag/Page';
import { DEFAULT_LEVELS, LogView } from '../../src/pages/trace/LogView';
import { buildTurn } from '../../src/pages/trace/steps';
import { TurnDetail } from '../../src/pages/trace/TurnDetail';
import { visibleTurns } from '../../src/pages/trace/TurnList';
import type { Seq } from '../../src/pages/trace/useLogs';
import { stubMatchMedia } from './mediaStub';
import { mountPage } from './mountPage';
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
  return mountPage(DiagPage, `/?${search.includes('still=0') ? '' : 'still=1'}${search}`);
}

it('under 1200 px picking a turn opens its detail in a drawer, and Esc closes it with the row still picked', async () => {
  stubMatchMedia(new Set(['(max-width: 1199px)']));
  mount('&tab=turns');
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

it('reads the steps of a turn under way again as agentd tells of each, not by the clock', async () => {
  const open = { ...TRACE_TURNS[0]!, turn_id: 'turn-now', trace_id: 'trace-now', result: 'open' as const };
  const reads = { events: 0, items: 0 };
  const fake = createFakeBridge({ surface: 'main', still: true, routes: [
    { method: 'GET', path: '/trace/turns', handler: () => ({ status: 200, body: { turns: [open] } }) },
    { method: 'GET', path: '/trace/turns/:id', handler: () => (reads.events++, { status: 200, body: { trace_id: open.trace_id, events: [], used: [] } }) },
    { method: 'GET', path: '/agent/runs/:id/items', handler: () => (reads.items++, { status: 200, body: { items: [] } }) },
  ] });
  const said: Record<'feed' | 'diag', Array<(e: StreamEvent) => void>> = { feed: [], diag: [] };
  const stream = (name: 'feed' | 'diag') => ({ subscribe: (cb: (e: StreamEvent) => void) => (said[name].push(cb), () => {}) });
  window.agenticComplex = { ...fake, feed: stream('feed'), diag: stream('diag') };
  const tell = (name: 'feed' | 'diag', event: string, data: object) => act(async () => said[name].forEach((cb) => cb({ event, id: null, data: JSON.stringify(data) })));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    mountPage(DiagPage, '/?still=1&tab=turns');
    await waitFor(() => expect(reads).toEqual({ events: 1, items: 1 }));
    await act(async () => void vi.advanceTimersByTime(30_000));
    expect(reads).toEqual({ events: 1, items: 1 });
    // A decision on the turn's trace names no turn.
    await tell('diag', 'decision', { kind: 'gate.decided', trace_id: open.trace_id, turn_id: null });
    await waitFor(() => expect(reads.events).toBe(2));
    // Her words as they come are not kept until the item is whole.
    const item = { run_id: open.turn_id, item_id: 'i1', kind: 'assistant_text' };
    await tell('feed', 'agent_item', { ...item, status: 'delta', text_delta: '好' });
    await tell('feed', 'agent_item', { ...item, run_id: 'another', status: 'completed' });
    expect(reads.items).toBe(1);
    await tell('feed', 'agent_item', { ...item, status: 'completed' });
    await waitFor(() => expect(reads.items).toBe(2));
  } finally {
    vi.useRealTimers();
  }
});

const ROW: WireTraceTurn = { trace_id: 't1', turn_id: 'u1', source: 'text', head: null, len: 4, producers: ['agentd'], started_at: '2026-11-24T10:00:00.000Z',
  result: 'failed', duration_ms: 900, provider: null, account_label: null, model: null, error_code: null, turn_state: null, turn_outcome: null, conversation_id: null };

it('finds a trace, model or error without interpreting embedded digits as a turn number', () => {
  const target = { ...ROW, turn_id: 'run-1', trace_id: 'abcd123f-cde', model: 'example-1', error_code: 'exit_1' };
  const numbers = new Map([[ROW.turn_id, 1], [target.turn_id, 2]]);
  const search = (q: string) => visibleTurns([target, ROW], numbers, q, 'all', 'all');
  for (const q of ['run-1', 'trace_id=abcd123f-cde', 'ABCD123F', ' exit_1 ', 'example-1']) expect(search(q)).toEqual([target]);
  expect(search('#0001')).toEqual([ROW]);
  expect(search('missing-1')).toEqual([]);
  // A link's whole id is that turn alone, not every turn whose id begins with it.
  const longer = { ...target, turn_id: 'run-12', trace_id: 'ffff', error_code: 'http_429' };
  for (const q of ['run-1', 'turn_id=run-1']) expect(visibleTurns([longer, target], numbers, q, 'all', 'all')).toEqual([target]);
  expect(visibleTurns([longer, target], numbers, '429', 'all', 'all')).toEqual([longer]);
});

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
    <TurnDetail row={ROW} no={1} turn={buildTurn({ row: ROW, events })} st="ok" emptyText="" convTitle={null} related={[]} onOpenChat={null} onLogs={() => {}} onCopy={onCopy} />,
  );
  fireEvent.click(screen.getByRole('button', { name: '复制 JSON' }));
  const json = onCopy.mock.calls[0]![0] as string;
  for (const gone of ['你好世界', '小纸条', '密钥过期了', 'error_message']) expect(json).not.toContain(gone);
  expect(json).toContain('kernel_failed');
});

it('a turn that ran two models, said two lines and lost a tool tells all of it', () => {
  const events = [
    event(1, 'observation.requested', { request_id: 'r1', mode: 'image' }),
    event(2, 'observation.requested', { request_id: 'r2', mode: 'text' }),
    event(3, 'observation.settled', { request_id: 'r2', state: 'ready' }),
    event(4, 'model.finished', { model: 'quick', stop_reason: 'handoff', input_tokens: 10, output_tokens: 1, cost_usd: 0.001 }),
    event(5, 'tool.started', { tool: 'Bash', call_id: 'c1' }),
    { ...event(6, 'line.parsed', {}), text: { text: '第一句' } },
    { ...event(7, 'line.parsed', {}), text: { text: '第二句' } },
    event(8, 'model.finished', { model: 'deep', stop_reason: 'end_turn', input_tokens: 20, output_tokens: 2, cost_usd: 0.002 }),
  ];
  const turn = buildTurn({ row: ROW, events });
  const step = (id: string) => turn.steps.find((s) => s.id === id)!;
  expect(turn).toMatchObject({ model: 'deep', tokens: { in: 30, out: 3, cache: null } });
  expect(turn.cost).toBeCloseTo(0.003);
  expect(step('ctx').sum.map((p) => p.t).join('')).toContain('仅文本');
  expect(step('line').raw!.lines).toEqual(['第一句', '第二句']);
  expect(step('tool-c1').st).toBe('unk');
  expect(buildTurn({ row: { ...ROW, result: 'interrupted' }, events }).steps.find((s) => s.id === 'tool-c1')!.st).toBe('cut');
});

it('a motion with no end is a success in no closed turn', () => {
  const motion = (result: 'open' | 'completed' | 'interrupted', ...phases: string[]) => buildTurn({ row: { ...ROW, result }, events: phases.map((phase, i) =>
    event(i + 1, 'behavior.receipt', { behavior_id: `b${i}`, behavior_type: 'perform', phase })) }).steps.find((s) => s.id === 'motion')!.st;
  expect([motion('completed', 'running'), motion('interrupted', 'prepared'), motion('completed', 'running', 'completed')]).toEqual(['unk', 'unk', 'unk']);
  expect([motion('open', 'running'), motion('completed', 'completed')]).toEqual(['ok', 'ok']);
});

it('shows an interrupted model separately from a model failure', () => {
  const step = (status: string) => buildTurn({ row: ROW, events: [
    { ...event(1, 'model.finished', { stop_reason: status === 'cancelled' ? 'client_cancel' : 'kernel_failed' }), status },
  ] }).steps.find((s) => s.id === 'model')!;
  const stopped = step('cancelled');
  expect(stopped.st).toBe('cut');
  expect(stopped.sum.map((p) => p.t).join('')).not.toContain('client_cancel');
  expect(JSON.stringify(stopped.kv)).toContain('client_cancel');
  expect(step('failed').st).toBe('fail');
});

it('says who decided an approval, and only the decision when that is unknown', () => {
  const ask = (attrs: Record<string, unknown>) => {
    const step = buildTurn({ row: ROW, events: [event(1, 'approval.decided', { request_id: 'q1', tool: 'Read', ...attrs })] }).steps.find((s) => s.icon === 'shield')!;
    return { name: step.name, sum: step.sum.map((p) => p.t).join(''), decision: step.kv.find(([k]) => k === '判定')![1].map((p) => p.t).join('') };
  };
  const said = (decision: string, by: string) => ask({ decision, by }).decision;
  expect(ask({ decision: 'allow', by: 'setting' })).toEqual({ name: '已允许', sum: 'Read │ 照你的设置允许', decision: '照你的设置允许' });
  expect(said('allow', 'card')).toBe('你在卡片上允许');
  expect(said('allow_session', 'card')).toBe('你在卡片上允许，本会话的同类操作也都允许');
  expect(said('deny', 'card')).toBe('你在卡片上拒绝');
  expect(said('allow', 'drop_scope')).toBe('文件是你拖进来的，直接允许');
  expect(said('allow', 'stated')).toBe('你的话里明说了，直接允许');
  expect(said('allow', 'conversation')).toBe('你在这个对话里允许过同类操作，直接允许');
  expect(said('allow', 'auto')).toBe('自动判断后允许');
  expect(said('deny', 'command')).toBe('照你说的命令拒绝');
  // agentd records native as deny, but never learns what the user answered there.
  expect(ask({ decision: 'deny', by: 'native' })).toEqual({ name: '已收回', sum: 'Read │ 你在编程工具里答复了', decision: '你在编程工具里答复了' });
  expect(ask({ decision: 'allow' })).toEqual({ name: '已允许', sum: 'Read', decision: '已允许' });
  expect(ask({ decision: 'deny', by: 'someone' })).toEqual({ name: '已拒绝', sum: 'Read', decision: '已拒绝' });
});

it('counts as asked only what went to the user', () => {
  const events = [event(1, 'approval.decided', { request_id: 'q1', decision: 'allow', by: 'setting' }), event(2, 'approval.opened', { request_id: 'q2' }), event(3, 'model.finished', {})];
  expect(buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'model')!.sum.map((p) => p.t).join('')).toContain('1 次请求');
});

it('shows the arguments of a tool call, and none when only their length was kept', () => {
  const args = '{"command": "npm test"}';
  const call = (text?: Record<string, unknown>) => {
    const started = { ...event(1, 'tool.started', { tool: 'Bash', call_id: 'c1', args: { len: args.length, head: text ? args.slice(0, 8) : '' } }), ...(text ? { text } : {}) };
    const step = buildTurn({ row: ROW, events: [started] }).steps.find((s) => s.icon === 'tool')!;
    return { sum: step.sum.map((p) => p.t).join(''), kv: step.kv.map(([k, v]) => [k, v.map((p) => p.t).join('')]) };
  };
  expect(call({ args })).toEqual({ sum: `Bash │ ${args}`, kv: [['工具', `Bash │ ${args}`]] });
  expect(call()).toEqual({ sum: 'Bash', kv: [] });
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
  expect(await screen.findByText('written later')).toBeTruthy();
});

it('日志 picks every line a folded row holds, so a copy leaves none out', () => {
  const line = (seq: number, text: string): Seq => ({ source: 'agentd', off: seq, at: Date.UTC(2026, 10, 23, 4, 0, seq), level: 'info', text, more: [], turn: null, seq, key: `k${seq}` });
  const logs = { status: 'success' as const, error: null, sources: [{ id: 'agentd' as const, file: 'agentd.log', bytes: 100, mtime: null, exists: true }], dirs: null, lines: [line(1, 'boom'), line(2, 'same'), line(3, 'same')],
    last: 3, retry: () => {} };
  const onSelect = vi.fn(), onF = vi.fn();
  const view = (last: number, sel: string[]) => <LogView logs={{ ...logs, last }} f={{ on: null, levels: DEFAULT_LEVELS, q: '', win: null, follow: true, pausedAt: 0 }} sel={new Set(sel)} now={0} searchRef={createRef()} turnNo={() => null} onF={onF} onSelect={onSelect} onTurn={() => {}} onCopy={() => {}} />;
  const { rerender } = render(view(3, []));
  fireEvent.mouseDown(screen.getByText('same'), { button: 2 });
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByText('same'));
  expect(onSelect).toHaveBeenCalledWith(['k2', 'k3'], false);
  // A range can end inside the folded row.
  rerender(view(3, ['k1', 'k2']));
  expect(document.querySelectorAll('[data-sel]')).toHaveLength(2);
  // A search typed before the first read holds no line back.
  rerender(view(0, []));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索日志' }), { target: { value: 'x' } });
  expect(onF).toHaveBeenLastCalledWith({ q: 'x', follow: true, pausedAt: 0 });
});

it('查看日志 starts with no search and no picked line left from before', async () => {
  const { router } = mount('&tab=turns');
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: '查看日志' }));
  const picked = () => document.querySelectorAll('[data-sel]').length;
  await open();
  await waitFor(() => {
    fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true });
    expect(picked()).toBeGreaterThan(0);
  });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索日志' }), { target: { value: 'no such line' } });
  act(() => router.history.push('/?still=1&tab=turns'));
  await open();
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: '搜索日志' })).value).toBe('');
  expect(picked()).toBe(0);
});

it('日志 copies only the picked lines the search still shows', async () => {
  mount('&tab=logs');
  const copied = vi.spyOn(getBridge().clipboard, 'writeText').mockResolvedValue(undefined);
  await screen.findByText(/Address already in use/);
  fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索日志' }), { target: { value: 'Address already in use' } });
  fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true });
  expect(copied.mock.calls[0]![0]).toContain('Address already in use');
  expect(copied.mock.calls[0]![0]).not.toContain('supervisor: STATUS');
});
