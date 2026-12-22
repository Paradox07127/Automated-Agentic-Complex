import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { NOW, WIRE_DELIVERIES, WIRE_TASK_ROWS } from '../../src/mock/fixtures';
import { DLV_T1_V1, DLV_T1_V2 } from '../../src/mock/fixtures/ids';
import { run } from '../../src/mock/fixtures/wire/runs';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { useChatTasks } from '../../src/pages/chat/useChatData';
import { loadOverview } from './overviewReads';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

/** Fake bridge as `window.agenticComplex` whose agentd answers `override(path)` when it returns a response, recording every path. */
function install(override: (path: string) => AgentdResponse<unknown> | null = () => null) {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  const real = bridge.agentd.request.bind(bridge.agentd);
  const calls: string[] = [];
  vi.spyOn(bridge.agentd, 'connection').mockResolvedValue('connected');
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
    calls.push(path);
    return (override(path) ?? (await real(method, path, body))) as never;
  });
  window.agenticComplex = bridge;
  return { bridge, calls };
}

const wrapperOf = (client: QueryClient) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };

describe('chat reads every page of the conversation’s tasks', () => {
  it('follows next_cursor', async () => {
    const [a, b] = WIRE_TASK_ROWS;
    const { calls } = install((path) => {
      if (!path.startsWith('/agent/tasks?')) return null;
      return path.includes('cursor=') ? { status: 200, body: { tasks: [b], next_cursor: null } } : { status: 200, body: { tasks: [a], next_cursor: 'p2' } };
    });
    const client = createQueryClient();
    pluginsOn('personal_agent');
    const { result } = renderHook(() => useChatTasks('conv-1', true), { wrapper: wrapperOf(client) });
    await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
    expect(result.current.query.data?.base.tasks).toHaveLength(2);
    const reads = calls.filter((p) => p.startsWith('/agent/tasks?'));
    expect(reads).toHaveLength(2);
    expect(reads.every((p) => p.includes('conversation_id=conv-1'))).toBe(true);
    expect(reads[1]).toContain('cursor=p2');
    client.clear();
  });

  it('are read again on a timer only while a run works, not while it waits for the user', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const row = WIRE_TASK_ROWS.find((r) => r.run_id === 'run-9c1e')!;
    let state = 'waiting_user';
    const { calls } = install((path) => {
      if (path.startsWith('/agent/tasks?')) return { status: 200, body: { tasks: [row], next_cursor: null } };
      if (path === '/agent/runs') return { status: 200, body: { runs: [run('run-9c1e', true, 0, state, NOW / 1000 - 60, null, 'conv-1')] } };
      return null;
    });
    const client = createQueryClient();
    pluginsOn('personal_agent');
    const { result } = renderHook(() => useChatTasks('conv-1', true), { wrapper: wrapperOf(client) });
    await waitFor(() => expect(Object.keys(result.current.query.data?.base.activeRuns ?? {})).toHaveLength(1));
    const runs = () => calls.filter((p) => p === '/agent/runs').length;
    const read = runs();
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(runs()).toBe(read);
    // A run back at work is followed again.
    state = 'running';
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.query.data?.base.activeRuns[Object.keys(result.current.query.data.base.activeRuns)[0]!]?.state).toBe('running'));
    const working = runs();
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(runs()).toBeGreaterThan(working);
    client.clear();
  });
});

describe('看一眼屏幕 needs screenshot sharing', () => {
  const props = (over: Partial<ComposerProps>): ComposerProps => ({
    history: false,
    busy: false,
    kernel: null,
    failed: null,
    sending: false,
    onSend: async () => 'sent' as const,
    onResend: () => {},
    onDiscardFailed: () => {},
    onRecheck: () => {},
    ...over,
  });

  it('is disabled with its reason while sharing is off', () => {
    const onSend = vi.fn();
    render(<Composer {...props({ onSend, lookOff: '隐私里没开「看一下」时附上截图' })} />);
    fireEvent.click(screen.getByRole('button', { name: '附加' }));
    const look = screen.getByRole('menuitemcheckbox', { name: /^附带当前屏幕识读/ });
    expect(look.getAttribute('aria-disabled')).toBe('true');
    expect(look.getAttribute('title')).toBe('隐私里没开「看一下」时附上截图');
    fireEvent.click(look);
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '看看这个' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息' }), { key: 'Enter' });
    expect(onSend).toHaveBeenLastCalledWith('看看这个', { look: false });
  });
});

describe('overview reviews list each task’s current version only', () => {
  it('drops an older undecided version', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const mock = createFakeBridge({ surface: 'main', still: true });
    const body = (await mock.agentd.request<Record<string, unknown>>('GET', '/agent/snapshot')).body!;
    const deliveries = WIRE_DELIVERIES.map((d) => (d.delivery_id === DLV_T1_V1 ? { ...d, state: 'presented', decided_at: null, decision_source: null } : d));
    install((path) => (path.startsWith('/agent/snapshot') ? { status: 200, body: { ...body, deliveries: { deliveries, next_cursor: null } } } : null));
    const s = await loadOverview(null, false);
    const reviews = s.pending.filter((p) => p.kind === 'review').map((p) => (p as { delivery_id: string }).delivery_id);
    expect(reviews).toContain(DLV_T1_V2);
    expect(reviews).not.toContain(DLV_T1_V1);
  });
});
