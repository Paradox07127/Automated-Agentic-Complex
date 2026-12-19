// Shell: the running plug-ins come from agentd `/capabilities`, whatever order its replies land in; ⌘N and the top bar follow what can be used.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Layout } from '../../src/shell/Layout';
import { CharacterPage } from '../../src/pages/character/Page';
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

it('⌘N with 派发任务与定时任务 on and both engines off leads to the prerequisite card, not the task editor', async () => {
  const router = await mount();
  setPlugins({ 'plugins.personal_agent': true, 'plugins.light_ai': false, 'plugins.harness_bridge': false });
  act(() => void fireEvent.keyDown(window, { key: 'n', metaKey: true }));
  expect(router.state.location.href).toBe('/features?item=plugins.light_ai&focus=set-plugins.light_ai');
});

/** Layout over the character page at 动作编排. */
async function mountChain() {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const character = createRoute({ getParentRoute: () => root, path: '/character', component: CharacterPage });
  const router = createRouter({ routeTree: root.addChildren([character]), history: createMemoryHistory({ initialEntries: ['/character?still=1&pane=chain'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

it('keeps the top bar at 动作编排 while the roster is empty and the editor is not there', async () => {
  vi.spyOn(window.agenticComplex!.character, 'list').mockResolvedValue([]);
  await mountChain();
  await screen.findByRole('region', { name: '当前无可用角色' });
  expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy();
  expect(screen.queryByRole('group', { name: '动作图' })).toBeNull();
});

it('hides the top bar while the 动作编排 editor fills the window', async () => {
  await mountChain();
  await screen.findByRole('group', { name: '动作图' });
  expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
});
