// 舞蹈 as a plug-in of its own, on by default: its node on 功能, the rail's 舞蹈 cell and the dance page while it is off, and
// turning it off while a dance plays on the desktop.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { Rail } from '../../src/pages/character/Rail';
import { FeaturesPage } from '../../src/pages/features/Page';
import { featureGraph } from '../../src/pages/features/graph';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { setNavRouter } from '../../src/shell/nav';
import { DEFAULT_PLUGINS, pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset, pluginsSaved } from './plugins';

let bridge: AgenticComplexBridge;
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const danceOff = () => setPlugins({ [pluginKey('dance')]: false });

function mount(page: () => React.ReactNode, search = '') {
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  vi.restoreAllMocks();
  window.location.hash = '';
});

describe('舞蹈 plug-in', () => {
  it('is on by default and stands in 创作与娱乐 on 功能', () => {
    expect(DEFAULT_PLUGINS.dance).toBe(true);
    const items = PLUGINS.map((p) => ({ id: p.id as string, requires: p.requires as readonly string[] }));
    expect(featureGraph(items, () => false).sections.find((s) => s.id === 'create')!.members).toContain('dance');
  });

  it('has a node on the canvas whose details list the rail\'s 舞蹈 cell, and turning it off stops the dance the desktop plays', async () => {
    await pluginsSaved();
    const listeners = new Set<(p: ActionProgress | null) => void>();
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    });
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    mount(FeaturesPage, `&item=${pluginKey('dance')}`);
    await waitFor(() => expect(document.querySelector('[data-node="dance"]')).not.toBeNull());
    const side = await screen.findByRole('complementary');
    await waitFor(() => expect(side.textContent).toContain('右侧的「舞蹈」格'));
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));
    await act(async () => listeners.forEach((l) => l({ id: 'mmd_a', tS: 3, durationS: 12, paused: false })));
    await act(async () => void fireEvent.click(within(side).getByRole('button', { name: /^关闭/ })));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect((await bridge.settings.read()).saved[pluginKey('dance')]).toBe(false);
  });
});

describe('舞蹈 off', () => {
  beforeEach(danceOff);

  it('the rail\'s 舞蹈 cell goes to its switch on 功能, not to the dance page', async () => {
    const router = mount(() => <Rail value="overview" onGo={() => {}} />);
    const cell = await screen.findByRole('button', { name: '舞蹈' });
    expect(cell.getAttribute('aria-description')).toBe('已关闭：请在「功能」开启「舞蹈」');
    await act(async () => void fireEvent.click(cell));
    expect(router.state.location.pathname).toBe('/features');
    expect(router.state.location.search).toMatchObject({ item: pluginKey('dance') });
  });

  it('the rail\'s 舞蹈 cell hands its way to 功能, not the dance page, to the page that asks before leaving', async () => {
    const onMmd = vi.fn();
    const router = mount(() => <Rail value="overview" onGo={() => {}} onMmd={onMmd} />);
    await act(async () => void fireEvent.click(await screen.findByRole('button', { name: '舞蹈' })));
    expect(onMmd).toHaveBeenCalledWith(expect.objectContaining({ page: 'features', item: pluginKey('dance') }));
    expect(router.state.location.pathname).toBe('/');
  });

  it('the dance page says 舞蹈 is off with where to turn it on, and asks the shell nothing of dances, a dropped file\'s scan neither', async () => {
    const asked = (['list', 'detail', 'scan', 'syncState', 'onSync'] as const).map((op) => vi.spyOn(bridge.mmd, op));
    const playlist = [vi.spyOn(bridge.character, 'getPlaylist'), vi.spyOn(bridge.avatar, 'playlistState')];
    const router = mount(() => <MmdPage shell={SHELL} />, '&drop=tok');
    const lib = await screen.findByRole('region', { name: '舞蹈库' });
    await waitFor(() => expect(within(lib).getByText('已关闭：请在「功能」开启「舞蹈」')).toBeTruthy());
    for (const op of [...asked, ...playlist]) expect(op).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(within(lib).getByRole('button', { name: '前往开启' })));
    expect(router.state.location.pathname).toBe('/features');
    expect(router.state.location.search).toMatchObject({ item: pluginKey('dance') });
  });
});
