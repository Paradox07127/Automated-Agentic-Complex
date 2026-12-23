// 运行记录 below 1200 px: a turn's detail opens in a right-hand drawer over the list instead of beside it.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireTraceTurn } from '../../src/domain/wire';
import { DiagPage } from '../../src/pages/diag/Page';
import { AgentdCallError } from '../../src/bridge/agentd';
import { createFakeBridge } from '../../src/bridge/fake';
import { TRACE_TURNS } from '../../src/mock/diag';
import { StepRows } from '../../src/pages/trace/StepRows';
import { buildTurn, type Step, type Turn } from '../../src/pages/trace/steps';
import { TurnDetail } from '../../src/pages/trace/TurnDetail';
import { stubMatchMedia } from './mediaStub';
import { pluginsOn, pluginsReset } from './plugins';

const NARROW = '(max-width: 1199px)';

beforeEach(() => pluginsOn());
afterEach(() => {
  pluginsReset();
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

function mount(search: string) {
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${/tab=/.test(search) ? '' : '&tab=turns'}${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe(' 运行记录 under 1200 px', () => {
  it('shows only the list; picking a turn opens its detail in a drawer, Esc closes it and the row stays picked', async () => {
    stubMatchMedia(new Set([NARROW]));
    mount('&demo=full');
    const list = await screen.findByRole('listbox', { name: '近 24 小时的轮次' });
    const rows = await within(list).findAllByRole('option');
    expect(screen.queryByRole('region', { name: '本轮详情' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();

    const row = rows[1]!;
    fireEvent.click(row);
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('region', { name: '本轮详情' })).toBeTruthy();
    await waitFor(() => expect(row.getAttribute('aria-selected')).toBe('true'));

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(within(list).getAllByRole('option')).toHaveLength(rows.length);
  });

  it('a log line\'s turn link opens that turn in the drawer', async () => {
    stubMatchMedia(new Set([NARROW]));
    // The fake bridge's log lines name no turn; tag each `turn <id prefix> …` line with its mock turn, and list the mock turns whatever today is.
    const route = { method: 'GET' as const, path: '/trace/turns', handler: ({ query }: { query: URLSearchParams }) => ({ status: 200, body: { turns: TRACE_TURNS.filter((r) => [null, r.turn_id].includes(query.get('turn_id'))) } }) };
    const fake = createFakeBridge({ surface: 'main', still: true, routes: [route] });
    const read = fake.logs.read;
    const turnOf = (text: string) => TRACE_TURNS.find((r) => text.startsWith(`turn ${r.turn_id.slice(0, 4)} `))?.turn_id ?? null;
    window.agenticComplex = { ...fake, logs: { ...fake.logs, read: async (req) => {
      const got = await read(req);
      return { ...got, lines: got.lines.map((l) => ({ ...l, turn: turnOf(l.text) })) };
    } } };
    const router = mount('&tab=logs');
    const log = await screen.findByRole('log', { name: '日志行' });
    await waitFor(() => expect(log.textContent).toContain('ritual settle failed'));
    const link = (await screen.findAllByRole('button', { name: /^第 \d+ 轮 ›$/ }))[0]!;
    fireEvent.click(link);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ tab: 'turns' }));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('region', { name: '本轮详情' })).toBeTruthy();
  });
});

describe(' 运行记录 复制 JSON', () => {
  it('keeps no text: every {len, head} head is blank and error_message is gone', () => {
    const row: WireTraceTurn = { trace_id: 't1', turn_id: 'u1', source: 'text', head: null, len: 4, producers: ['agentd'], started_at: '2026-11-24T10:00:00.000Z',
      result: 'failed', duration_ms: 900, provider: null, account_label: null, model: null, error_code: null, turn_state: null, turn_outcome: null, conversation_id: null };
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const events = [
      { ...t1(1), kind: 'input.received', status: 'ok', t_wall: '2026-11-24T10:00:00.000Z', attrs: { source: 'text', text: { len: 4, head: '你好世界' } }, text: { text: '你好世界' } },
      { ...t1(2), kind: 'context.assembled', status: 'ok', t_wall: '2026-11-24T10:00:00.100Z', attrs: { items: [{ type: 'note', note: { len: 3, head: '小纸条' } }] } },
      { ...t1(3), kind: 'turn.settled', status: 'failed', t_wall: '2026-11-24T10:00:00.900Z', attrs: { error_code: 'kernel_failed', error_message: '密钥过期了' } },
    ];
    const onCopy = vi.fn();
    render(
      <TurnDetail row={row} no={1} turn={buildTurn({ row, events })} st="ok" emptyText="" convTitle={null} related={[]} onRetry={() => {}} onOpenChat={null}
        onLogs={() => {}} onCopy={onCopy} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '复制 JSON' }));
    const [json, toast] = onCopy.mock.calls[0]! as [string, string];
    expect(toast).toBe('已复制本轮事件 JSON（不含正文内容）');
    for (const gone of ['你好世界', '小纸条', '密钥过期了', 'error_message']) expect(json).not.toContain(gone);
    const out = JSON.parse(json) as Array<{ attrs: Record<string, unknown> }>;
    expect(out[0]!.attrs.text).toEqual({ len: 4, head: '' });
    expect(out[2]!.attrs.error_code).toBe('kernel_failed');
  });
});

const ROW: WireTraceTurn = { trace_id: 't1', turn_id: 'u1', source: 'text', head: null, len: 4, producers: ['agentd'], started_at: '2026-11-24T10:00:00.000Z',
  result: 'ok', duration_ms: 900, provider: null, account_label: null, model: null, error_code: null, turn_state: null, turn_outcome: null, conversation_id: null };
const step = (st: Step['st'], p: Partial<Step> = {}): Step => ({ id: 'tool', icon: 'tool', name: 'Bash', sub: false, t0: 0, dur: 100, st, sum: [], kv: [], ...p });
const turnOf = (steps: Step[], p: Partial<Turn> = {}): Turn => ({ steps, total: 900, ttft: null, tokens: null, cost: null, model: null, stop: null, code: null, input: null, events: [], ...p });
const detail = (p: Partial<Parameters<typeof TurnDetail>[0]>) => (
  <TurnDetail row={ROW} no={1} turn={turnOf([])} st="ok" emptyText="" convTitle={null} related={[]} onRetry={() => {}} onOpenChat={null} onLogs={() => {}} onCopy={() => {}} {...p} />
);

describe(' 运行记录 经过', () => {
  it('a tool the user declined, dismissed or let expire says so, not as an error', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const codes = ['user_declined', 'user_dismissed', 'approval_expired'];
    const events = codes.flatMap((code, i) => [
      { ...t1(2 * i + 1), kind: 'tool.started', status: 'ok', t_wall: `2026-11-24T10:00:00.${i}00Z`, attrs: { call_id: `c${i}`, tool: 'Bash' } },
      { ...t1(2 * i + 2), kind: 'tool.settled', status: 'ok', t_wall: `2026-11-24T10:00:00.${i}50Z`, attrs: { call_id: `c${i}`, tool: 'Bash', outcome: 'completed', error_code: code } },
    ]);
    const tools = buildTurn({ row: ROW, events }).steps.filter((s) => s.icon === 'tool');
    expect(tools).toHaveLength(3);
    const said = tools.map((s) => [...s.sum, ...s.kv.flatMap(([k, v]) => [{ t: k }, ...v])].map((p) => p.t).join(''));
    for (const [i, text] of said.entries()) {
      expect(text).not.toContain(codes[i]);
      expect(text).not.toContain('错误');
    }
    expect(said[0]).toContain('用户拒绝了确认卡片');
    expect(said[1]).toContain('用户关掉了确认卡片');
    expect(said[2]).toContain('确认卡片已过期');
  });

  it('上下文 says the screen was read from observation.settled\'s state; a screenshot that was not read is not claimed', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const looked = (state: string) => [
      { ...t1(1), kind: 'observation.requested', status: 'ok', t_wall: '2026-11-24T10:00:00.100Z', attrs: { request_id: 'r1', mode: 'image', purpose: 'current', window_id: 7 } },
      { ...t1(2), kind: 'observation.settled', status: state === 'ready' ? 'ok' : 'failed', t_wall: '2026-11-24T10:00:00.300Z', attrs: { request_id: 'r1', state } },
    ];
    const ctxText = (state: string) => {
      const ctx = buildTurn({ row: ROW, events: looked(state), mems: [{ id: 'f1', text: '喜欢猫' }] }).steps.find((s) => s.id === 'ctx')!;
      return [...ctx.sum, ...ctx.kv.flatMap(([k, v]) => [{ t: k }, ...v])].map((p) => p.t).join('');
    };
    const ready = ctxText('ready');
    expect(ready).not.toContain('无观察记录');
    expect(ready).toContain('读取了屏幕');
    expect(ready).toContain('含截图');
    const failed = ctxText('failed');
    expect(failed).not.toContain('截图');
    expect(failed).toContain('没有读到屏幕');
  });

  it('模型 that called no tool says it replied and why it stopped, with no line that no tool was called', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const events = [
      { ...t1(1), kind: 'model.started', status: 'ok', t_wall: '2026-11-24T10:00:00.100Z', attrs: { model: 'm' } },
      { ...t1(2), kind: 'model.finished', status: 'ok', t_wall: '2026-11-24T10:00:00.800Z', attrs: { model: 'm', stop_reason: 'end_turn' } },
    ];
    const model = buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'model')!;
    expect(model.sum.map((p) => p.t).join('')).toBe('生成回复 │ 结束原因：end_turn');
  });

  it('判断 decided before the turn\'s input keeps its length at the start of the axis', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const events = [
      { ...t1(1), kind: 'judge.decided', status: 'ok', t_wall: '2026-11-24T09:59:59.700Z', duration_ms: 500, attrs: { answers: [] } },
      { ...t1(2), kind: 'gate.decided', status: 'ok', t_wall: '2026-11-24T09:59:59.900Z', attrs: { speak: true } },
      { ...t1(3), kind: 'input.received', status: 'ok', t_wall: '2026-11-24T10:00:00.000Z', attrs: { source: 'proactive' } },
    ];
    const judge = buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'judge')!;
    expect([judge.t0, judge.dur]).toEqual([0, 500]);
  });

  it('语音 is played out only when every requested clause ended; 首段音频 is timed from its own request', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const at = (ms: number) => `2026-11-24T10:00:00.${String(ms).padStart(3, '0')}Z`;
    const events = [
      { ...t1(1), kind: 'speech.requested', status: 'ok', t_wall: at(100), attrs: { speech_id: 'a', line_id: 'l1' } },
      { ...t1(2), kind: 'speech.requested', status: 'ok', t_wall: at(200), attrs: { speech_id: 'b', line_id: 'l1' } },
      { ...t1(3), kind: 'speech.first_audio', status: 'ok', t_wall: at(500), attrs: { speech_id: 'b' } },
      { ...t1(4), kind: 'playback.ended', status: 'ok', t_wall: at(800), attrs: { speech_id: 'b' } },
    ];
    const tts = buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'tts')!;
    const text = tts.sum.map((p) => p.t).join('');
    expect(text).toContain('首段音频 300 ms');
    expect(text).not.toContain('│ 播放完成');
    expect(text).toContain('│ 未收到播放完成回执');
  });

  it('语音 on an open turn is still playing until line.parsed closes its clauses', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const at = (ms: number) => `2026-11-24T10:00:00.${String(ms).padStart(3, '0')}Z`;
    const events = [
      { ...t1(1), kind: 'model.started', status: 'ok', t_wall: at(50), attrs: {} },
      { ...t1(2), kind: 'speech.requested', status: 'ok', t_wall: at(100), attrs: { speech_id: 'a', line_id: 'l1' } },
      { ...t1(3), kind: 'speech.first_audio', status: 'ok', t_wall: at(300), attrs: { speech_id: 'a' } },
      { ...t1(4), kind: 'playback.ended', status: 'ok', t_wall: at(600), attrs: { speech_id: 'a' } },
    ];
    const said = (evs: typeof events) => buildTurn({ row: { ...ROW, result: 'open' }, events: evs }).steps.find((s) => s.id === 'tts')!.sum.map((p) => p.t).join('');
    expect(said(events)).toBe('首段音频 200 ms │ 播放中');
    const parsed = { ...t1(5), kind: 'line.parsed', status: 'ok', t_wall: at(700), attrs: {} };
    expect(said([...events, parsed])).toBe('首段音频 200 ms │ 播放完成');
  });

  it('动作 with two behaviors fails when one was refused, and names that one', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const at = (ms: number) => `2026-11-24T10:00:00.${String(ms).padStart(3, '0')}Z`;
    const events = [
      { ...t1(1), kind: 'behavior.dispatched', status: 'ok', t_wall: at(100), attrs: { behavior_id: 'b1', behavior_type: 'face' } },
      { ...t1(2), kind: 'behavior.receipt', status: 'ok', t_wall: at(150), attrs: { behavior_id: 'b1', behavior_type: 'face', phase: 'rejected', reason: null } },
      { ...t1(3), kind: 'behavior.dispatched', status: 'ok', t_wall: at(200), attrs: { behavior_id: 'b2', behavior_type: 'motion' } },
      { ...t1(4), kind: 'behavior.receipt', status: 'ok', t_wall: at(600), attrs: { behavior_id: 'b2', behavior_type: 'motion', phase: 'completed', reason: null } },
    ];
    const motion = buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'motion')!;
    expect(motion.st).toBe('fail');
    expect(motion.sum.map((p) => p.t).join('')).toBe('face │ 角色画面已拒绝');
  });

  it('动作 cut short names the behavior that was cut, not the first one', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const at = (ms: number) => `2026-11-24T10:00:00.${String(ms).padStart(3, '0')}Z`;
    const events = [
      { ...t1(1), kind: 'behavior.dispatched', status: 'ok', t_wall: at(100), attrs: { behavior_id: 'b1', behavior_type: 'face' } },
      { ...t1(2), kind: 'behavior.receipt', status: 'ok', t_wall: at(150), attrs: { behavior_id: 'b1', behavior_type: 'face', phase: 'completed', reason: null } },
      { ...t1(3), kind: 'behavior.dispatched', status: 'ok', t_wall: at(200), attrs: { behavior_id: 'b2', behavior_type: 'motion' } },
      { ...t1(4), kind: 'behavior.receipt', status: 'ok', t_wall: at(600), attrs: { behavior_id: 'b2', behavior_type: 'motion', phase: 'interrupted', reason: null } },
    ];
    const motion = buildTurn({ row: ROW, events }).steps.find((s) => s.id === 'motion')!;
    expect(motion.st).toBe('cut');
    expect(motion.sum.map((p) => p.t).join('')).toBe('motion │ 已中断');
    // A clip played by the finished behavior does not name the cut one either.
    const played = { ...t1(5), kind: 'motion.started', status: 'ok', t_wall: at(120), attrs: { behavior_id: 'b1', clip: 'wave' } };
    const named = buildTurn({ row: ROW, events: [...events, played] }).steps.find((s) => s.id === 'motion')!;
    expect(named.sum.map((p) => p.t).join('')).toBe('motion │ 已中断');
  });

  it('an approval agentd answered from the dropped files does not say the user answered a dialog', () => {
    const t1 = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const via = (by: string) => {
      const events = [{ ...t1(1), kind: 'approval.decided', status: 'ok', t_wall: '2026-11-24T10:00:00.200Z', attrs: { request_id: 'q1', tool: 'Read', decision: 'allow', by } }];
      const ask = buildTurn({ row: ROW, events }).steps.find((s) => s.icon === 'shield')!;
      return ask.kv.find(([k]) => k === '操作来源')![1].map((p) => p.t).join('');
    };
    expect(via('drop_scope')).toBe('按用户拖入的文件自动判定，没有询问用户');
    expect(via('native')).toBe('用户通过系统弹窗操作');
  });
});

describe(' 运行记录 本轮详情', () => {
  it('counts cache reads into the turn\'s input: their share and the token total', () => {
    render(detail({ turn: turnOf([], { tokens: { in: 2000, out: 500, cache: 18000, write: null } }) }));
    expect(screen.getByText(/缓存 90%/)).toBeTruthy();
    expect(screen.getByText('20.5k')).toBeTruthy();
  });

  it('counts cache writes into the turn\'s input too, read from the model\'s finish event', () => {
    const ev = (seq: number) => ({ v: 1, event_id: `e${seq}`, trace_id: 't1', turn_id: 'u1', turn_generation: null, span_id: `s${seq}`, parent_span_id: null,
      causation_id: null, producer: 'agentd', producer_epoch: 1, seq, t_mono_ms: seq });
    const events = [
      { ...ev(1), kind: 'input.received', status: 'ok', t_wall: '2026-11-24T10:00:00.000Z', attrs: { source: 'text', text: { len: 4, head: '' } } },
      { ...ev(2), kind: 'model.finished', status: 'ok', t_wall: '2026-11-24T10:00:00.800Z',
        attrs: { input_tokens: 2000, output_tokens: 500, cache_read_tokens: 2000, cache_write_tokens: 16000 } },
    ];
    render(detail({ turn: buildTurn({ row: ROW, events }) }));
    expect(screen.getByText(/缓存 10%/)).toBeTruthy();
    expect(screen.getByText('20.5k')).toBeTruthy();
  });

  it('says why the turn could not be read', () => {
    render(detail({ turn: null, st: 'error', error: new AgentdCallError(0, 'offline', undefined, null, 'offline') }));
    expect(screen.getByText('无法读取该轮次')).toBeTruthy();
    expect(screen.getByText('后台服务未运行')).toBeTruthy();
  });

  it('opens a step that fails after the turn was first drawn; a failed step with nothing to show opens nothing', () => {
    const r = render(<StepRows turn={turnOf([step('ok', { kv: [['exit', [{ t: '1' }]]] })])} related={null} onCopy={() => {}} />);
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy();
    r.rerender(<StepRows turn={turnOf([step('fail', { kv: [['exit', [{ t: '1' }]]] })])} related={null} onCopy={() => {}} />);
    expect(screen.getByRole('button', { expanded: true })).toBeTruthy();
    cleanup();
    render(<StepRows turn={turnOf([step('fail')])} related={null} onCopy={() => {}} />);
    expect(document.querySelector('[data-open]')).toBeNull();
  });

  it('a step\'s raw copy key leaves the outcome to the page\'s toast: it does not turn to 已复制 before the clipboard answered', () => {
    const onCopy = vi.fn();
    render(<StepRows turn={turnOf([step('fail', { raw: { label: '工具输出', lines: ['exit 1'], open: true } })])} related={null} onCopy={onCopy} />);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(onCopy).toHaveBeenCalledWith('exit 1');
    expect(screen.queryByRole('button', { name: '已复制' })).toBeNull();
  });

  it('a step waiting on approval wraps its words in the narrow state cell and keeps the wait on one line', () => {
    render(<StepRows turn={turnOf([step('wait', { dur: 12_000 })])} related={null} onCopy={() => {}} />);
    const lamp = document.querySelector('[data-stub="StatusLamp"]')!;
    expect(lamp.hasAttribute('data-wrap')).toBe(true);
    expect(lamp.textContent).toBe('待批准 12\u00a0s');
  });
});
