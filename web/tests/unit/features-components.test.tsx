// 功能's canvas reads the components only for the voice card; an install done there restarts the backend once, as on 关于.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { componentsBody } from '../../src/mock/components';
import { FeaturesPage } from '../../src/pages/features/Page';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

const componentReads = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter(([, p]) => String(p).startsWith('/components')).length;

async function mount() {
  const bridge = window.agenticComplex!;
  const request = vi.spyOn(bridge.agentd, 'request');
  const list = vi.spyOn(bridge.components, 'list').mockResolvedValue([]);
  const restart = vi.spyOn(bridge.supervisor, 'restart');
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('[data-node="voice"]')).not.toBeNull());
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  return { request, list, restart };
}

describe('功能 canvas and the components', () => {
  beforeEach(() => {
    // A done install the shell does not launch with.
    const body = { ...componentsBody(), jobs: [{ id: 'voice.gsv', version: '1.1.0', op: 'install' as const, state: 'done' as const, fraction: 1, reason: null }] };
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [{ method: 'GET', path: '/components', handler: () => ({ status: 200, body }) }] });
  });
  afterEach(() => {
    cleanup();
    pluginsReset();
    vi.restoreAllMocks();
    delete window.agenticComplex;
  });

  it('reads no components while the voice plug-in is off', async () => {
    setPlugins({ [pluginKey('voice')]: false });
    const { request, list } = await mount();
    expect(componentReads(request)).toBe(0);
    expect(list).not.toHaveBeenCalled();
  });

  it('reads them for the voice card once voice is on, and restarts the backend once for a done install', async () => {
    pluginsOn('voice');
    const { request, restart } = await mount();
    await waitFor(() => expect(componentReads(request)).toBeGreaterThan(0));
    await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(restart).toHaveBeenCalledWith('agentd');
  });
});
