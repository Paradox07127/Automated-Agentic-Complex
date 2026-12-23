// Diag: a streamed `state` carries the feed's `seq` beside the blocks (feed.py Feed.publish).
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StreamEvent } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { DIAG_STATE_KEY } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { DIAG_STATE } from '../../src/mock/diag';
import { DiagPage } from '../../src/pages/diag/Page';
import { useDiagSnap, useDiagStream, useSideReads } from '../../src/pages/diag/useDiag';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

it('a streamed state outlives a /diag/state read that was under way when it came', async () => {
  let push: (e: StreamEvent) => void = () => {};
  let answer = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  let asked = false;
  const request = ((method, path, body) =>
    path === '/diag/state' ? new Promise<unknown>((r) => ((asked = true), (answer = () => r({ status: 200, body: DIAG_STATE })))) : fake.agentd.request(method, path, body)) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request }, diag: { subscribe: (on) => ((push = on), () => {}) } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  renderHook(() => (useDiagStream(true, () => {}), useDiagSnap(true)), { wrapper });
  await waitFor(() => expect(asked).toBe(true));
  const newer = { ...DIAG_STATE, observation: { ...DIAG_STATE.observation, paused_until: '2026-11-30T15:00:00+08:00' } };
  act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(newer) } as StreamEvent));
  await act(async () => answer());
  expect(client.getQueryData(DIAG_STATE_KEY)).toEqual(newer);
});

it('a streamed state reads /capabilities and the permissions again: a voice that degraded or a permission granted meanwhile shows', async () => {
  let push: (e: StreamEvent) => void = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  const request = vi.spyOn(fake.agentd, 'request');
  const perms = vi.spyOn(fake.permissions, 'status');
  window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => (useDiagStream(true, () => {}), useSideReads(true, 'overview')), { wrapper });
  await waitFor(() => expect(result.current.caps.isSuccess && result.current.perms.isSuccess).toBe(true));
  const caps = () => request.mock.calls.filter(([, p]) => p === '/capabilities').length;
  expect([caps(), perms.mock.calls.length]).toEqual([1, 1]);
  act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
  await waitFor(() => expect([caps(), perms.mock.calls.length]).toEqual([2, 2]));
});

it('a streamed state on a tab that shows neither the permissions nor the renderer\'s details reads neither of them', async () => {
  let push: (e: StreamEvent) => void = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  const perms = vi.spyOn(fake.permissions, 'status');
  const details = vi.spyOn(fake.avatar, 'details');
  const sup = vi.spyOn(fake.supervisor, 'state');
  window.agenticComplex = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => (useDiagStream(true, () => {}), useSideReads(true, 'flow')), { wrapper });
  await waitFor(() => expect(result.current.supervisor.isSuccess).toBe(true));
  act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
  await waitFor(() => expect(sup).toHaveBeenCalledTimes(2));
  expect([perms.mock.calls.length, details.mock.calls.length]).toEqual([0, 0]);
});

it('supervisor.state brings the shell\'s readings once; a re-read goes without them and adds its own, keeping 30 minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const t0 = Date.parse('2026-12-22T10:00:00+08:00');
  vi.setSystemTime(t0);
  let push: (e: StreamEvent) => void = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  const old = { at: t0 - 29 * 60_000, cpuPercent: 1, memoryMB: 100 };
  const recent = { at: t0 - 20_000, cpuPercent: 2, memoryMB: 110 };
  const state = vi.fn(async (o?: { history?: boolean }) => ({
    agentd: { state: 'running', pid: 1, cpuPercent: 3, memoryMB: 120, ...(o?.history !== false && { history: [old, recent] }) },
    avatar: { state: 'stopped', pid: null, cpuPercent: null, memoryMB: null, ...(o?.history !== false && { history: [] }) },
  }) as Awaited<ReturnType<AgenticComplexBridge['supervisor']['state']>>);
  window.agenticComplex = { ...fake, supervisor: { ...fake.supervisor, state }, diag: { subscribe: (on) => ((push = on), () => {}) } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => (useDiagStream(true, () => {}), useSideReads(true, 'proc')), { wrapper });
  await waitFor(() => expect(result.current.supervisor.isSuccess).toBe(true));
  const reread = async (at: number, reads: number) => {
    vi.setSystemTime(at);
    act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(DIAG_STATE) } as StreamEvent));
    await waitFor(() => expect(state).toHaveBeenCalledTimes(reads));
    await waitFor(() => expect(result.current.supervisor.isFetching).toBe(false));
  };
  await reread(t0 + 2 * 60_000, 2);
  expect(state.mock.calls).toEqual([[], [{ history: false }]]);
  const now = { at: t0 + 2 * 60_000, cpuPercent: 3, memoryMB: 120 };
  expect(result.current.supervisor.data?.agentd.history).toEqual([recent, now]);
  expect(result.current.supervisor.data?.avatar.history).toEqual([]);
  // As the shell keeps them: at least 10 s apart.
  await reread(t0 + 2 * 60_000 + 2000, 3);
  expect(result.current.supervisor.data?.agentd.history).toEqual([recent, now]);
});

it('/diag/state read again with the same answer draws once, not again when the read starts', async () => {
  const fake = createFakeBridge({ surface: 'main' });
  let answer: (() => void) | null = null;
  const request = ((method, path, body) =>
    answer === null || path !== '/diag/state' ? fake.agentd.request(method, path, body) : new Promise((r) => (answer = () => r(fake.agentd.request(method, path, body))))) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  let drawn = 0;
  const { result } = renderHook(() => (drawn++, useDiagSnap(true)), { wrapper });
  await waitFor(() => expect(result.current.data).toBeTruthy());
  answer = () => {};
  // react-query hands its updates to the page on a later task.
  const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
  const before = drawn;
  act(() => void client.refetchQueries({ queryKey: DIAG_STATE_KEY }));
  await settle();
  act(() => answer?.());
  await settle();
  expect(drawn - before).toBe(1);
});

it('agentd leaving running in the shell\'s runtime push turns the header off 实时 and shows the offline banner; its return re-reads', async () => {
  const listeners = new Set<(s: RuntimeSnapshot) => void>();
  const runtime = (s: RuntimeSnapshot) => listeners.forEach((cb) => cb(s));
  const fake = createFakeBridge({ surface: 'main' });
  const connection = vi.fn(fake.agentd.connection);
  const bridge: AgenticComplexBridge = {
    ...fake,
    app: { ...fake.app, onRuntime: (cb) => (listeners.add(cb), () => listeners.delete(cb)) },
    agentd: { ...fake.agentd, connection },
  };
  window.agenticComplex = bridge;
  const snap = await fake.app.runtime();
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  // As main.tsx wires every page.
  const client = createQueryClient();
  refetchFailedWhenAgentdUp(client, (cb) => bridge.app.onRuntime(cb));
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const lamp = () => screen.getAllByRole('status').map((s) => s.textContent ?? '').join(' ');
  await waitFor(() => expect(lamp()).toContain('实时'));
  expect(screen.queryByText('后台服务没有响应')).toBeNull();
  const reads = connection.mock.calls.length;
  act(() => runtime({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'stopped', pid: null } } }));
  await waitFor(() => expect(lamp()).toContain('已断开'));
  expect(lamp()).not.toContain('实时');
  expect(screen.getByText('后台服务没有响应')).toBeTruthy();
  act(() => runtime({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'running', pid: 2 } } }));
  await waitFor(() => expect(lamp()).toContain('实时'));
  expect(connection.mock.calls.length).toBeGreaterThan(reads);
});
