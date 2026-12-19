// Leaving 设置 or 功能 asks only for drafts not applied: a saved row that waits for a backend restart goes on, the shell restarts it.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => {
  pluginsOn();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  pluginsReset();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

async function mount() {
  await pluginsSaved();
  const bridge = getBridge();
  const root = createRootRoute({ component: Outlet });
  const features = createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage });
  const chat = createRoute({ getParentRoute: () => root, path: '/chat', component: () => <p>对话页</p> });
  const router = createRouter({ routeTree: root.addChildren([features, chat]), history: createMemoryHistory({ initialEntries: ['/features?still=1&view=list'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  // Plug-ins still take a backend restart; every one is on here (pluginsOn), once config.json is read.
  const plugin = await screen.findByRole('switch', { name: '外部智能体接入' });
  await waitFor(() => expect(plugin.getAttribute('aria-checked')).toBe('true'));
  await act(async () => fireEvent.click(plugin));
  return { bridge, router, leave: () => act(async () => void router.navigate({ to: '/chat' })) };
}

const dialog = () => screen.queryByRole('dialog');

describe('leaving 功能 with a saved change that waits for a backend restart', () => {
  it('does not ask and goes on', async () => {
    const m = await mount();
    await m.leave();
    expect(dialog()).toBeNull();
    await screen.findByText('对话页');
  });
});

describe('功能 and 设置 hold their own drafts', () => {
  async function mountAt(entry: string) {
    await pluginsSaved();
    const root = createRootRoute({ component: Outlet });
    const features = createRoute({ getParentRoute: () => root, path: '/features', component: FeaturesPage });
    const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: SettingsPage });
    const router = createRouter({ routeTree: root.addChildren([features, settings]), history: createMemoryHistory({ initialEntries: [entry] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  }

  it('going from 功能 with a draft to 设置 asks; moving within 功能 does not', async () => {
    const router = await mountAt('/features?still=1&view=list&demo=draft');
    await screen.findByRole('switch', { name: '外部智能体接入' });
    await act(async () => void router.navigate({ to: '/features', search: { still: '1', view: 'list', demo: 'draft', item: 'tts' } }));
    expect(dialog()).toBeNull();
    expect(router.state.location.search).toMatchObject({ item: 'tts' });
    await act(async () => void router.navigate({ to: '/settings', search: { still: '1', group: 'kernel' } }));
    expect(dialog()).not.toBeNull();
    expect(router.state.location.pathname).toBe('/features');
  });

  it('moving within 设置 with a draft does not ask', async () => {
    const router = await mountAt('/settings?still=1&group=kernel&demo=draft');
    await screen.findByRole('region', { name: '当前内核' });
    await act(async () => void router.navigate({ to: '/settings', search: { still: '1', group: 'general', demo: 'draft' } }));
    expect(dialog()).toBeNull();
    expect(router.state.location.search).toMatchObject({ group: 'general' });
  });
});

describe('leaving 设置 with a kernel picked that its plug-in turned away', () => {
  it('applies the pick with the plug-in, which the shell restarts the backend for', async () => {
    pluginsOn(...PLUGINS.map((p) => p.id).filter((id) => id !== 'harness_bridge'));
    await pluginsSaved();
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      const res = await real(method, path, body);
      if (method !== 'GET' || path !== '/character/runtime') return res as never;
      const off = (id: string, title: string) => ({ id, title, available: false, reason: 'plugin_off' });
      return { ...res, body: { ...(res.body as object), backend: 'pi', available_backends: [{ id: 'pi', title: 'Pi', available: true, reason: null }, off('codex', 'Codex')] } } as never;
    });
    const save = vi.spyOn(bridge.settings, 'save');
    const root = createRootRoute({ component: Outlet });
    const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: SettingsPage });
    const chat = createRoute({ getParentRoute: () => root, path: '/chat', component: () => <p>对话页</p> });
    const router = createRouter({ routeTree: root.addChildren([settings, chat]), history: createMemoryHistory({ initialEntries: ['/settings?still=1&group=kernel'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    // Every step is done, so 谁来回答 is folded until its cell opens it.
    await act(async () => fireEvent.click(within(await screen.findByRole('list', { name: 'AI 引擎设置步骤' })).getByRole('button', { name: /谁来回答/ })));
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: '更换内核' })));
    const codex = await screen.findByRole('radio', { name: 'Codex' });
    await act(async () => fireEvent.click(codex.closest('tr')!));
    await act(async () => void router.navigate({ to: '/chat' }));
    await act(async () => fireEvent.click(within(dialog()!).getByRole('button', { name: '应用' })));
    expect(save).toHaveBeenLastCalledWith({ 'plugins.harness_bridge': true });
    await screen.findByText('对话页');
  });
});
