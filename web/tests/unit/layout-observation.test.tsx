// 免打扰 turned on or off: the record pages read what agentd keeps again.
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
  freeRoam: false, quiet: false, quietUntil: null,
  dock: { open: false, side: 'right', compact: false }, hidden: false, gpuLoad: null, tts: 'ready', character: null, characters: [], hotkeys: {},
  pips: { voice: 'on' }, plugins: [],
};

it('reads what agentd recorded again after 免打扰 changed: 流水线 shows it', async () => {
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
  const n = diag.mock.calls.length;
  await act(async () => send({ ...STATE, quiet: true }));
  await vi.waitFor(() => expect(diag).toHaveBeenCalledTimes(n + 1));
});
