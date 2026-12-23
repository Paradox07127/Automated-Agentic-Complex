import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { Layout } from '../../src/shell/Layout';
import { getPlugins } from '../../src/shell/plugins';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

type Reply = AgentdResponse<{ plugins: Record<string, boolean> }>;
const running = (on: boolean): Reply => ({ status: 200, body: { plugins: { personal_agent: on } } });

it('功能 says that the switches could not be read while agentd runs, 重试 reads them, an older reply does not undo it, and a restarted agentd is asked again', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const request = bridge.agentd.request.bind(bridge.agentd);
  const reads: Array<(r: Reply) => void> = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
    path === '/capabilities' ? new Promise((resolve) => reads.push(resolve as (r: Reply) => void)) : request(method, path, body));
  const followers: Array<(s: RuntimeSnapshot) => void> = [];
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((f) => (followers.push(f), () => {}));
  const agentd = (agentd_connection: string, pid: number) =>
    act(async () => followers.forEach((f) => f({ agentd_connection, processes: { agentd: { state: 'running', pid } }, installs: {} } as unknown as RuntimeSnapshot)));
  const client = createQueryClient();
  refetchFailedWhenAgentdUp(client, bridge.app.onRuntime);
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const features = createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage });
  const router = createRouter({ routeTree: root.addChildren([features]), history: createMemoryHistory({ initialEntries: ['/features?still=1'] }) });
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
  await screen.findByRole('navigation', { name: '主导航' });
  const bar = () => screen.queryAllByRole('alert').find((a) => a.textContent?.includes('无法确认功能开关状态'));

  await agentd('offline', 1);
  await agentd('connected', 2);
  await act(async () => reads.at(-1)!({ status: 503, body: null }));
  await waitFor(() => expect(bar()).toBeTruthy());
  await act(async () => void fireEvent.click(within(bar()!).getByRole('button', { name: '重试' })));
  await act(async () => reads.at(-1)!(running(true)));
  await waitFor(() => expect(bar()).toBeUndefined());
  const asked = reads.length;
  await act(async () => reads[0]!(running(false)));
  expect(getPlugins().personal_agent).toBe(true);

  await agentd('offline', 2);
  await agentd('connected', 3);
  await waitFor(() => expect(reads.length).toBeGreaterThan(asked));
  await act(async () => reads.at(-1)!(running(false)));
  await waitFor(() => expect(getPlugins().personal_agent).toBe(false));
});
