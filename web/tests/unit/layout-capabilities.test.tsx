// Shell: the running plug-ins come from agentd `/capabilities`, whatever order its replies land in; ⌘N and the top bar follow what can be used.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { Layout } from '../../src/shell/Layout';
import { setNavRouter } from '../../src/shell/nav';
import { getPlugins, setPlugins } from '../../src/shell/plugins';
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
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  return router;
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

/** Layout with 功能 under it, its `/capabilities` reads held and agentd's runtime pushed by the test. */
async function mountFeatures() {
  const reads = heldCapabilities();
  let runtime: (s: unknown) => void = () => {};
  vi.spyOn(window.agenticComplex!.app, 'onRuntime').mockImplementation((f) => ((runtime = f as typeof runtime), () => {}));
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const features = createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage });
  const router = createRouter({ routeTree: root.addChildren([features]), history: createMemoryHistory({ initialEntries: ['/features?still=1'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('navigation', { name: '主导航' });
  return { reads, runtime: (state: string) => act(() => runtime({ processes: { agentd: { state, pid: 2 } } })) };
}
const unavailable: Reply = { status: 503, body: null };
const capsBar = () => screen.queryAllByRole('alert').find((a) => a.textContent?.includes('无法确认功能开关状态'));

it('says on 功能 that the switches could not be read while agentd runs, and 重试 reads them again', async () => {
  const { reads, runtime } = await mountFeatures();
  runtime('running');
  await act(async () => reads.at(-1)!(unavailable));
  const bar = capsBar()!;
  expect(bar.textContent).toContain('无法确认功能开关状态：该功能模块暂不可用');
  const before = reads.length;
  await act(async () => void fireEvent.click(within(bar).getByRole('button', { name: '重试' })));
  expect(reads.length).toBe(before + 1);
  await act(async () => reads.at(-1)!(running(true)));
  expect(capsBar()).toBeUndefined();
  expect(getPlugins().personal_agent).toBe(true);
});

it('says nothing on 功能 while agentd is still starting', async () => {
  const { reads, runtime } = await mountFeatures();
  runtime('starting');
  await act(async () => reads.forEach((answer) => answer(unavailable)));
  expect(capsBar()).toBeUndefined();
});

it('⌘N with 派发任务与定时任务 on and both engines off leads to the prerequisite card, not the task editor', async () => {
  const router = await mount();
  setPlugins({ 'plugins.personal_agent': true, 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  act(() => void fireEvent.keyDown(window, { key: 'n', metaKey: true }));
  expect(router.state.location.href).toBe('/features?item=plugins.light_ai&focus=set-plugins.light_ai');
});
