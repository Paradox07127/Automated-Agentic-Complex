// Overview wiring: the page's reads, writes and feed against agentd's real shapes.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createDispatcher } from '../../src/bridge/fake/agentd';
import { createQueryClient } from '../../src/data/queryClient';
import { fromInteraction, sortPending, type Approval, type Question } from '../../src/domain';
import { mockRoutes, type MockRoute } from '../../src/mock';
import { NOW, WIRE_CHARACTER_STATE, WIRE_DIAG_BUDGET, WIRE_DIAG_CONNECTIONS, WIRE_DIAG_GATE, WIRE_INTERACTIONS, WIRE_RUNTIME } from '../../src/mock/fixtures';
import { A1, A2, A3, DLV_T1_V2, Q1 } from '../../src/mock/fixtures/ids';
import { overviewOf, readRole, readSnapshot, type OverviewSnapshot } from '../../src/pages/overview/load';
import { useOverview } from '../../src/pages/overview/useOverview';
import { useOverviewActions } from '../../src/pages/overview/useOverviewActions';
import { toast as pushToast } from '../../src/shell/toast';
import { WIRE_INTERACTION_APPROVAL } from './interactionApproval';
import { pluginsOn, pluginsReset } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

/** The other pages' routes for these reads, answered here in agentd's shapes. */
const WIRE_SIDE: MockRoute[] = [
  { method: 'GET', path: '/character/state', handler: () => ({ status: 200, body: WIRE_CHARACTER_STATE }) },
  { method: 'GET', path: '/character/runtime', handler: () => ({ status: 200, body: WIRE_RUNTIME }) },
  { method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: { budget: WIRE_DIAG_BUDGET, gate: WIRE_DIAG_GATE, connections: WIRE_DIAG_CONNECTIONS } }) },
];

/** `hold(path)` keeps a request waiting until it answers its own promise; it answers immediately with `null`. */
function serve(extra: MockRoute[] = [], hold: (path: string) => Promise<void> | null = () => null) {
  const dispatch = createDispatcher([...mockRoutes, ...WIRE_SIDE, ...extra]);
  return vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path, body) => {
    await hold(path);
    return dispatch(method, path, body);
  });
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
  it('shows pending from the snapshot parts: approvals, the open question and the unreviewed delivery', async () => {
    serve();
    const s = overviewOf(await readSnapshot(null, false));
    expect(sortPending(s.pending).map((p) => p.id)).toEqual([A1, A2, A3, Q1, `r-${DLV_T1_V2}`]);
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // seconds_left 23 of a 55 s window, read at NOW: it opened 32 s ago.
    expect(a2.since).toBe(NOW - 32_000);
    expect(a2.generation).toBe(7);
  });

  it('a /diag/state without its blocks blanks what she does, not who she is', async () => {
    serve([{ method: 'GET', path: '/diag/state', handler: () => ({ status: 200, body: {} }) }]);
    const s = await readRole();
    expect(s.role).toEqual({ app: null, doing: null });
    expect(s.character.name).not.toBeNull();
  });
});

async function snap(): Promise<OverviewSnapshot> {
  serve();
  const s = overviewOf(await readSnapshot(null, false));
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
  it('decides a hook approval with its generation and a character approval through its interaction', async () => {
    const s = await snap();
    const { spy, hook } = actions();
    const a2 = s.pending.find((p) => p.id === A2) as Approval;
    // The decisions settle with agentd's reply; the request goes out at once.
    act(() => void hook.result.current.onApprove(a2, 'allow'));
    expect(spy).toHaveBeenCalledWith('POST', `/approvals/${A2}/decision`, { generation: 7, decision: 'allow' }, undefined);
    const questions = [{ id: 'decision', question: 'Allow?', options: [{ label: 'Allow' }, { label: 'Deny' }] }];
    const q = fromInteraction({ ...WIRE_INTERACTION_APPROVAL, data: { ...WIRE_INTERACTION_APPROVAL.data!, questions } }, NOW) as Question;
    act(() => void hook.result.current.onAnswer(q, 'deny'));
    expect(spy).toHaveBeenCalledWith('POST', `/agent/interactions/${WIRE_INTERACTION_APPROVAL.request_id}/answer`, { expected_version: 1, answers: { decision: ['Deny'] } }, undefined);
  });

  it('a 409 on a decision says it was settled elsewhere and reads again', async () => {
    const s = await snap();
    const { toast, refetch, hook } = actions([{ method: 'POST', path: '/approvals/:id/decision', handler: () => ({ status: 409, body: { ok: false, error: 'generation_mismatch' } }) }]);
    act(() => void hook.result.current.onApprove(s.pending.find((p) => p.id === A2) as Approval, 'deny'));
    await waitFor(() => expect(refetch).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith('提交决定：已在其他位置更新，已重新读取', { severity: 'warning' });
  });

  it('an answer saved with resume_required offers 继续, which posts the continue with the revision agentd lists now', async () => {
    const s = await snap();
    const { spy, toast, hook } = actions([
      { method: 'POST', path: '/agent/interactions/:id/answer', handler: () => ({ status: 200, body: { ...WIRE_INTERACTIONS[0]!, revision: 3, resume_required: true } }) },
      { method: 'GET', path: '/agent/interactions', handler: () => ({ status: 200, body: { requests: [{ ...WIRE_INTERACTIONS[0]!, state: 'answered', revision: 5 }] } }) },
      { method: 'POST', path: '/agent/interactions/:id/continue', handler: () => ({ status: 202, body: {} }) },
    ]);
    await act(() => hook.result.current.onReply(s.pending.find((p) => p.id === Q1) as Question, { scope: ['包含'] }));
    const offered = toast.mock.calls.flatMap(([, o]) => (o?.action ? [o.action as { label: string; onClick: () => void }] : []));
    expect(offered.map((x) => x.label)).toEqual(['继续']);
    act(() => offered[0]!.onClick());
    await waitFor(() => expect(spy).toHaveBeenCalledWith('POST', `/agent/interactions/${Q1}/continue`, { expected_version: 5 }, undefined));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('已继续执行'));
  });
});

describe('overview feed', () => {
  function live(on = { snapshot: true, role: false }, client = createQueryClient(), hold?: (path: string) => Promise<void> | null) {
    const spy = serve([], hold);
    let emit: (e: StreamEvent) => void = () => {};
    const feed = vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((onEvent) => ((emit = onEvent), () => {}));
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const hook = renderHook(() => useOverview(null, null, on), { wrapper });
    const snapshots = () => spy.mock.calls.filter(([, p]) => p.startsWith('/agent/snapshot')).length;
    return { hook, feed, snapshots, send: (event: string) => act(() => emit({ event, id: null, data: '{}' })) };
  }

  it('shows no cached request and holds no feed once the plug-ins that own the snapshot are off', async () => {
    const client = createQueryClient();
    serve();
    client.setQueryData(['overview', null, 'snapshot'], await readSnapshot(null, false));
    const { hook, feed } = live({ snapshot: false, role: true }, client);
    await waitFor(() => expect(hook.result.current.data.character.name).not.toBeNull());
    expect(hook.result.current.data.pending).toEqual([]);
    expect(feed).not.toHaveBeenCalled();
  });

  it('reads a cached snapshot again when a page comes back, so a settled or expired approval goes', async () => {
    const client = createQueryClient();
    serve();
    client.setQueryData(['overview', null, 'snapshot'], await readSnapshot(null, false));
    vi.restoreAllMocks();
    const { snapshots } = live(undefined, client);
    await waitFor(() => expect(snapshots()).toBe(1));
  });

  it('an event that lands while a read is under way reads again once that read ends', async () => {
    let held: ReturnType<typeof gate> | null = null;
    const { hook, snapshots, send } = live(undefined, undefined, (p) => (p.startsWith('/agent/snapshot') && held ? held.wait : null));
    await waitFor(() => expect(hook.result.current.q.isSuccess && !hook.result.current.q.isFetching).toBe(true));
    const n = snapshots();
    const first = (held = gate());
    send('approval');
    await waitFor(() => expect(snapshots()).toBe(n + 1));
    send('approval');
    held = null;
    first.open();
    await waitFor(() => expect(snapshots()).toBe(n + 2));
  });
});
