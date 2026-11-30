// Shell: the running plug-ins come from agentd `/capabilities`, whatever order its replies land in.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Layout } from '../../src/shell/Layout';
import { getPlugins } from '../../src/shell/plugins';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

type Reply = AgentdResponse<{ plugins: Record<string, boolean> }>;
const running = (on: boolean): Reply => ({ status: 200, body: { plugins: { personal_agent: on } } });

/** Holds every `/capabilities` read until the test answers it. */
function heldCapabilities() {
  const bridge = window.agenticComplex!;
  const request = bridge.agentd.request.bind(bridge.agentd);
  const reads: Array<(r: Reply) => void> = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
    path === '/capabilities' ? new Promise((resolve) => reads.push(resolve as (r: Reply) => void)) : request(method, path, body));
  return reads;
}

async function mount() {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
}

it('keeps the newest read when an older reply lands after it', async () => {
  const reads = heldCapabilities();
  let runtime: (s: unknown) => void = () => {};
  vi.spyOn(window.agenticComplex!.app, 'onRuntime').mockImplementation((f) => ((runtime = f as typeof runtime), () => {}));
  await mount();
  act(() => runtime({ processes: { agentd: { state: 'running', pid: 2 } } }));
  const older = reads.slice(0, -1);
  await act(async () => reads.at(-1)!(running(true)));
  await act(async () => older.forEach((answer) => answer(running(false))));
  expect(getPlugins().personal_agent).toBe(true);
});
