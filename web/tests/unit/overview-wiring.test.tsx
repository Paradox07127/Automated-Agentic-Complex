// Overview wiring: the page's reads, writes and feed against agentd's real shapes.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { createQueryClient } from '../../src/data/queryClient';
import { sortPending, versionOf, type Approval, type Question } from '../../src/domain';
import { mockRoutes, type MockRoute } from '../../src/mock';
import { NOW, WIRE_APPROVALS, WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { A1, A2, A3, Q1 } from '../../src/mock/fixtures/ids';
import { overviewOf, readSnapshot, type OverviewSnapshot } from '../../src/data/overview';
import { useOverview } from '../../src/data/overview';
import { useOverviewActions } from '../../src/features/approval/useOverviewActions';
import { toast as pushToast } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

/** The other pages' routes for these reads, answered here in agentd's shapes. */
const WIRE_SIDE: MockRoute[] = [
  { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: WIRE_RUNTIME }) },
  { method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: { budget: WIRE_DIAG_BUDGET, gate: WIRE_DIAG_GATE, connections: WIRE_DIAG_CONNECTIONS } }) },
];

function serve(extra: MockRoute[] = []) {
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation(createDispatcher([...mockRoutes, ...WIRE_SIDE, ...extra]));
}

function gate() {
  let open: () => void = () => {};
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open: () => act(() => open()) };
}

beforeEach(() => pluginsOn());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

describe('overview reads', () => {
  it('shows pending from the snapshot parts: approvals and the open question; a delivery is not one', async () => {
    serve();
    const s = overviewOf(await readSnapshot());
    expect(sortPending(s.pending).map((p) => p.id)).toEqual([A1, A2, A3, Q1]);
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // seconds_left 23 of a 55 s window, read at NOW: it opened 32 s ago.
    expect(a2.since).toBe(NOW - 32_000);
    expect(a2.generation).toBe(7);
  });
});

async function snap(): Promise<OverviewSnapshot> {
  serve();
  const s = overviewOf(await readSnapshot());
  vi.restoreAllMocks();
  return s;
}

function actions(extra: MockRoute[] = []) {
  const spy = serve(extra);
  const toast = vi.mocked(pushToast).mockClear();
  const refetch = vi.fn();
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useOverviewActions(refetch), { wrapper });
  return { spy, toast, refetch, client, hook };
}

describe('overview writes', () => {
  it('decides an approval with its generation', async () => {
    const s = await snap();
    const { spy, hook } = actions();
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // The decisions settle with agentd's reply; the request goes out at once.
    act(() => void hook.result.current.onApprove(a2, 'allow'));
    expect(spy).toHaveBeenCalledWith('POST', `/approvals/${A2}/decision`, { generation: 7, decision: 'allow' }, undefined);
  });

  it('a lasting yes to a program is not called one for this session', async () => {
    const s = await snap();
    const { toast, hook } = actions();
    await act(() => hook.result.current.onApprove({ ...(s.pending.find((p) => p.id === A2) as Approval), session_scope: { kind: 'pilot', detail: 'my-agent' } }, 'allow_session'));
    expect(String(toast.mock.calls[0]![0])).toMatch(/^已批准[^（]/);
  });

  it("a question of another operator's says so, not that it was settled elsewhere", async () => {
    const s = await snap();
    const { toast, hook } = actions([{ method: 'POST', path: '/agent/interactions/:id/answer', handler: () => ({ status: 409, body: { error: 'interaction_character_changed' } }) }]);
    await act(() => hook.result.current.onReply(s.pending.find((p) => p.id === Q1) as Question, { scope: ['包含'] }));
    expect(String(toast.mock.calls[0]![0])).toContain('这是另一位角色的提问，切换回去后继续');
  });

  it('a 409 on a decision says it was settled elsewhere and reads again', async () => {
    const s = await snap();
    const { toast, refetch, hook } = actions([{ method: 'POST', path: '/approvals/:id/decision', handler: () => ({ status: 409, body: { ok: false, error: 'generation_mismatch' } }) }]);
    act(() => void hook.result.current.onApprove(s.pending.find((p) => p.id === A2) as Approval, 'deny'));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith('提交决定：已在其他位置更新，已重新读取', { severity: 'warning' });
  });

  it('an answer goes out once with the revision the user saw, and the item is settled', async () => {
    const s = await snap();
    const { spy, toast, hook } = actions();
    const q = s.pending.find((p) => p.id === Q1) as Question;
    await act(() => hook.result.current.onReply(q, { scope: ['包含'] }));
    expect(spy.mock.calls.filter(([m]) => m === 'POST')).toEqual([['POST', `/agent/interactions/${Q1}/answer`, { expected_version: q.revision, answers: { scope: ['包含'] } }, undefined]]);
    expect(hook.result.current.decided[versionOf(q)]).toBe(true);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining(q.title), { severity: 'success' });
  });
});

describe('overview feed', () => {
  function live(on = true, client = createQueryClient(), handler?: MockRoute['handler']) {
    serve(handler ? [{ method: 'GET', path: '/agent/snapshot', handler }] : []);
    let emit: (e: StreamEvent) => void = () => {};
    const feed = vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((onEvent) => ((emit = onEvent), () => {}));
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useOverview(on), { wrapper });
    return { hook, feed, send: (event: string) => act(() => emit({ event, id: null, data: '{}' })) };
  }

  it('shows no cached request and holds no feed once the plug-ins that own the snapshot are off', async () => {
    const client = createQueryClient();
    serve();
    client.setQueryData(['overview', 'snapshot'], await readSnapshot());
    const { hook, feed } = live(false, client);
    expect(hook.result.current.data.pending).toEqual([]);
    expect(feed).not.toHaveBeenCalled();
  });

  it('drops a cached approval already settled when the page reopens', async () => {
    const client = createQueryClient();
    serve();
    client.setQueryData(['overview', 'snapshot'], await readSnapshot());
    vi.restoreAllMocks();
    const { hook } = live(true, client, () => ({ status: 200, body: { approvals: null } }));
    await waitFor(() => expect(hook.result.current.data.pending).toEqual([]));
  });

  it.each(['first', 'later'])('keeps an approval arriving during the %s read', async (when) => {
    const held = gate();
    let hold = when === 'first', arrived = false;
    const { hook, send } = live(true, createQueryClient(), async () => {
      const approvals = arrived ? WIRE_APPROVALS : [];
      if (hold) await held.wait;
      return { status: 200, body: { approvals: { approvals } } };
    });
    if (!hold) {
      await waitFor(() => expect(hook.result.current.q.isSuccess).toBe(true));
      hold = true;
      send('approval');
    }
    arrived = true;
    send('approval');
    held.open();
    await waitFor(() => expect(hook.result.current.data.pending.some((p) => p.id === A2)).toBe(true));
  });
});
