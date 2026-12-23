// Diag: a streamed `state` carries the feed's `seq` beside the blocks (feed.py Feed.publish).
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { DIAG_STATE_KEY, pushDiagState } from '../../src/data/diag';
import { createQueryClient } from '../../src/data/queryClient';
import { DiagPage } from '../../src/pages/diag/Page';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

it('a push of the changed blocks keeps the others, and one that meets a read on its way has it made again', async () => {
  const client = createQueryClient();
  pushDiagState(client, 'state', JSON.stringify({ seq: 1, body: { mood: 'calm' }, turn: { phase: null } }));
  pushDiagState(client, 'blocks', JSON.stringify({ seq: 2, body: { mood: 'happy' } }));
  expect(client.getQueryData(DIAG_STATE_KEY)).toEqual({ body: { mood: 'happy' }, turn: { phase: null } });
  const answers = [{ body: { mood: 'calm' } }, { body: { mood: 'sad' } }];
  const observer = new QueryObserver(client, { queryKey: DIAG_STATE_KEY, queryFn: async () => answers.shift() });
  const stop = observer.subscribe(() => {});
  pushDiagState(client, 'blocks', JSON.stringify({ seq: 3, body: { mood: 'sad' } }));
  await waitFor(() => expect(client.getQueryData(DIAG_STATE_KEY)).toEqual({ body: { mood: 'sad' } }));
  stop();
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
