import { QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider, useRouterState, type AnyRouter, type RouteComponent } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, DesktopState } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { refetchFailedWhenAgentdUp } from '../../src/data/agentdUp';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { Layout } from '../../src/shell/Layout';
import { getPlugins } from '../../src/shell/plugins';
import { MODAL_ROOT_ID } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  pluginsReset();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
  delete (Element.prototype as Partial<Element>).animate;
});

/** With motion on, every run lasts until the returned call. */
function holdRuns(): () => void {
  let end = () => {};
  const finished = new Promise<void>((resolve) => (end = resolve));
  Object.assign(Element.prototype, { animate: () => ({ finished, play() {}, cancel() {}, effect: { target: null } }) });
  return end;
}

/** The main window's frame over these pages, by path. */
function mount(pages: Record<string, RouteComponent>, start: string, client = createQueryClient()): AnyRouter {
  stubMatchMedia();
  const root = createRootRoute({ component: Layout });
  const router = createRouter({
    routeTree: root.addChildren(Object.entries(pages).map(([path, component]) => createRoute({ getParentRoute: () => root, path, component }))),
    history: createMemoryHistory({ initialEntries: [start] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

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
    act(async () => followers.forEach((f) => f({ agentd_connection, processes: { agentd: { state: 'running', pid }, avatar: { state: 'running' } }, installs: {} } as unknown as RuntimeSnapshot)));
  const client = createQueryClient();
  refetchFailedWhenAgentdUp(client, bridge.app.onRuntime);
  mount({ '/features': FeaturesPage }, '/features?still=1', client);
  await screen.findByRole('navigation', { name: '主导航' });
  const bar = () => screen.queryAllByRole('alert').find((a) => a.textContent?.includes('读取各项功能的状态失败'));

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

it('the page that leaves stays on screen as it was shown until its clip ends, itself and not a copy, while the next one is up', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main' });
  const end = holdRuns();
  const Tasks = () => <p>{useRouterState({ select: (s) => (s.location.search as { tab?: string }).tab ?? 'no tab' })}</p>;
  const router = mount({ '/tasks': Tasks, '/diag': () => <p>next page</p> }, '/tasks?tab=run');
  const page = await screen.findByText('run');
  await act(() => router.navigate({ to: '/diag' }));
  await screen.findByText('next page');
  expect(page.isConnected).toBe(true);
  expect(page.textContent).toBe('run');
  expect(page.closest('[data-page-exit="tasks"]')).toHaveProperty('inert', true);
  await act(async () => end());
  expect(page.isConnected).toBe(false);
  expect(screen.getByText('next page')).toBeTruthy();
});

const STATE: DesktopState = {
  freeRoam: false, quiet: false, quietUntil: null,
  dock: { open: false, side: 'right', compact: false }, hidden: false, gpuLoad: null, tts: 'ready', character: null, characters: [], hotkeys: {},
  pips: { voice: 'on' }, plugins: [],
};

it.each([
  ['what agentd recorded again after 免打扰 changed: 流水线 shows it', ['diag', 'state'], true, { quiet: true }],
  ['a page its plug-in was off for again once that is switched on without a restart', ['live', 'context'], false, { plugins: ['screen_live' as const] }],
])('reads %s', async (_, queryKey, answers, change) => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    return () => {};
  });
  const client = createQueryClient();
  const read = vi.fn(() => answers ? Promise.resolve({}) : Promise.reject(new Error('plugin_off')));
  new QueryObserver(client, { queryKey, queryFn: read }).subscribe(() => {});
  mount({}, '/', client);
  await screen.findByRole('navigation', { name: '主导航' });
  await act(async () => send(STATE));
  const n = read.mock.calls.length;
  await act(async () => send({ ...STATE, ...change }));
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(n + 1));
});

it('a page opened by a key press is named in its heading, which takes the focus while the page with the key leaves, and in the window title', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main' });
  holdRuns();
  const router = mount({ '/home': () => <button type="button" onClick={() => void router.navigate({ to: '/memory' })}>open</button>, '/memory': () => <p>memory</p> }, '/home');
  const key = await screen.findByRole('button', { name: 'open' });
  key.focus();
  fireEvent.click(key);
  await screen.findByText('memory');
  const title = screen.getByRole('heading', { level: 1, name: '记忆' });
  await waitFor(() => expect(document.activeElement).toBe(title));
  expect(document.title).toBe('记忆 — Agentic Complex');
});

it('the command palette lies in the modal layer, so what moves on the page below it stands still', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  mount({ '/tasks': () => <p>正文</p> }, '/tasks');
  await screen.findByText('正文');
  act(() => void window.dispatchEvent(new Event('ac:open-palette')));
  const palette = await screen.findByRole('dialog');
  expect(document.getElementById(MODAL_ROOT_ID)!.contains(palette)).toBe(true);
});

it('a part of the page that takes the command palette’s key keeps it', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  mount({ '/tasks': () => <input aria-label="field" onKeyDown={(e) => e.preventDefault()} /> }, '/tasks');
  const field = await screen.findByRole('textbox', { name: 'field' });
  fireEvent.keyDown(field, { key: 'k', code: 'KeyK', metaKey: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK', metaKey: true });
  expect(await screen.findByRole('dialog')).toBeTruthy();
});
