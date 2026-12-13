// Shell: quiet, 开会 and the pause changed outside the page (her wheel, search, the menu bar) reach the main window through
// `desktop.onState`, and the overview's `/state` read is read again.
import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge, SURFACE_OPS } from '../../src/bridge/fake';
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
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, meeting: false, pausedUntil: null,
  dock: { open: false, side: 'right', compact: false }, character: null, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' }, computerUseActive: false, plugins: [],
};

it('the main window may watch desktop.onState', () => {
  expect(SURFACE_OPS.main).toContain('desktop.onState');
});

it('reads the overview\'s /state again when quiet, 开会 or the pause change, and for nothing else desktop.onState says', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    return () => {};
  });
  const client = createQueryClient();
  const role = vi.fn(async () => ({}));
  const other = vi.fn(async () => ({}));
  const watch = (queryKey: unknown[], queryFn: () => Promise<object>) =>
    new QueryObserver(client, { queryKey, queryFn, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {});
  watch(['overview', null, 'role'], role);
  watch(['overview', null, 'work', 'snapshot'], other);
  stubMatchMedia();
  const router = createRouter({ routeTree: createRootRoute({ component: Layout }), history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  const after = async (s: DesktopState) => {
    await act(async () => send(s));
    return role.mock.calls.length;
  };
  expect(await after(STATE)).toBe(1);
  expect(await after({ ...STATE, hidden: true, plugins: ['light_ai'] })).toBe(1);
  expect(await after({ ...STATE, meeting: true })).toBe(2);
  expect(await after({ ...STATE, meeting: true, pausedUntil: 1_800_000_000_000 })).toBe(3);
  expect(await after({ ...STATE, meeting: true, pausedUntil: 1_800_000_000_000, quietUntil: 1_800_000_000_000 })).toBe(4);
  expect(await after({ ...STATE, meeting: true, pausedUntil: 1_800_000_000_000, quietUntil: 1_800_000_000_000, hidden: true })).toBe(4);
  expect(await after(STATE)).toBe(5);
  expect(other).toHaveBeenCalledTimes(1);
});

it('reads the overview\'s /state again after a change that lands while its first read is still out', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    return () => {};
  });
  const client = createQueryClient();
  let first!: (v: object) => void;
  const role = vi.fn((): Promise<object> => (role.mock.calls.length === 1 ? new Promise((ok) => { first = ok; }) : Promise.resolve({ read: 'after' })));
  new QueryObserver(client, { queryKey: ['overview', null, 'role'], queryFn: role, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {});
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
  await act(async () => first({ read: 'before' }));
  expect(role).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(['overview', null, 'role'])).toEqual({ read: 'after' });
});
