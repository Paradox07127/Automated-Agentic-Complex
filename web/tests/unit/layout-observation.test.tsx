// A pause from the menu bar: the record pages read what agentd keeps again.
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Layout } from '../../src/shell/Layout';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

const STATE: DesktopState = {
  hidden: false, freeRoam: false, quietUntil: null, meeting: false, pausedUntil: null,
  dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' }, plugins: [],
};

it('reads what agentd recorded again after the pause changed from the menu bar: 流水线 shows the pause from it', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    return () => {};
  });
  const client = createQueryClient();
  const diag = vi.fn(() => Promise.resolve({}));
  new QueryObserver(client, { queryKey: ['diag', 'state'], queryFn: diag }).subscribe(() => {});
  stubMatchMedia();
  const router = createRouter({ routeTree: createRootRoute({ component: Layout }), history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  await act(async () => send(STATE));
  await act(async () => send({ ...STATE, meeting: true }));
  const n = diag.mock.calls.length;
  await act(async () => send({ ...STATE, meeting: true, pausedUntil: Date.now() + 600_000 }));
  await vi.waitFor(() => expect(diag).toHaveBeenCalledTimes(n + 1));
});
