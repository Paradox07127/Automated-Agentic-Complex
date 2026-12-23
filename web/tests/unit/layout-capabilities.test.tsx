import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { FeaturesPage } from '../../src/pages/features/Page';
import { Layout } from '../../src/shell/Layout';
import { getPlugins } from '../../src/shell/plugins';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';
import { WithQuery } from './withQuery';

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

type Reply = AgentdResponse<{ plugins: Record<string, boolean> }>;
const running = (on: boolean): Reply => ({ status: 200, body: { plugins: { personal_agent: on } } });

it('功能 says that the switches could not be read while agentd runs, 重试 reads them, and an older reply does not undo it', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const request = bridge.agentd.request.bind(bridge.agentd);
  const reads: Array<(r: Reply) => void> = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) =>
    path === '/capabilities' ? new Promise((resolve) => reads.push(resolve as (r: Reply) => void)) : request(method, path, body));
  let runtime: (s: unknown) => void = () => {};
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((f) => ((runtime = f as typeof runtime), () => {}));
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const features = createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage });
  const router = createRouter({ routeTree: root.addChildren([features]), history: createMemoryHistory({ initialEntries: ['/features?still=1'] }) });
  render(<RouterProvider router={router} />, { wrapper: WithQuery });
  await screen.findByRole('navigation', { name: '主导航' });
  const bar = () => screen.queryAllByRole('alert').find((a) => a.textContent?.includes('无法确认功能开关状态'));

  act(() => runtime({ agentd_connection: 'connected', processes: { agentd: { state: 'running', pid: 2 }, avatar: { state: 'running' } }, installs: {} }));
  await act(async () => reads.at(-1)!({ status: 503, body: null }));
  await act(async () => void fireEvent.click(within(bar()!).getByRole('button', { name: '重试' })));
  await act(async () => reads.at(-1)!(running(true)));
  expect(bar()).toBeUndefined();
  await act(async () => reads[0]!(running(false)));
  expect(getPlugins().personal_agent).toBe(true);
});
