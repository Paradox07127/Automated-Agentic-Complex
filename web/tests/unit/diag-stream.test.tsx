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
import { NOW } from '../../src/mock/fixtures';
import { DiagPage } from '../../src/pages/diag/Page';
import { useDiagSnap, useDiagStream } from '../../src/pages/diag/useDiag';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

it('a streamed state with seq keeps the diag page up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  let push: (e: StreamEvent) => void = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  const bridge: AgenticComplexBridge = { ...fake, diag: { subscribe: (on) => ((push = on), () => {}) } };
  window.agenticComplex = bridge;
  const root = createRootRoute({ component: DiagPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?tab=state'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: '主动发言闸门' });
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  act(() => push({ event: 'state', id: 'b-270', data: JSON.stringify({ seq: 270, ...DIAG_STATE }) } as StreamEvent));
  expect(await screen.findByRole('region', { name: '主动发言闸门' })).toBeTruthy();
  expect(screen.queryByText(/Something went wrong/)).toBeNull();
  expect(screen.queryByText(/"seq"/)).toBeNull();
  spy.mockRestore();
});

it('a streamed state outlives a /diag/state read that was under way when it came', async () => {
  let push: (e: StreamEvent) => void = () => {};
  let answer = () => {};
  const fake = createFakeBridge({ surface: 'main' });
  const request = ((method, path, body) =>
    path === '/diag/state' ? new Promise<unknown>((r) => (answer = () => r({ status: 200, body: DIAG_STATE }))) : fake.agentd.request(method, path, body)) as AgenticComplexBridge['agentd']['request'];
  window.agenticComplex = { ...fake, agentd: { ...fake.agentd, request }, diag: { subscribe: (on) => ((push = on), () => {}) } };
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => (useDiagStream(true, () => {}), useDiagSnap(true)), { wrapper });
  await waitFor(() => expect(result.current.fetchStatus).toBe('fetching'));
  const newer = { ...DIAG_STATE, observation: { ...DIAG_STATE.observation, paused_until: '2026-11-30T15:00:00+08:00' } };
  act(() => push({ event: 'state', id: 'b-1', data: JSON.stringify(newer) } as StreamEvent));
  await act(async () => answer());
  expect(client.getQueryData(DIAG_STATE_KEY)).toEqual(newer);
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
