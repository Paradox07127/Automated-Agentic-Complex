// 运行记录 below 1200 px: a turn's detail opens in a right-hand drawer over the list instead of beside it.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireTraceTurn } from '../../src/domain/wire';
import { DiagPage } from '../../src/pages/diag/Page';
import { AgentdCallError } from '../../src/bridge/agentd';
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
});
