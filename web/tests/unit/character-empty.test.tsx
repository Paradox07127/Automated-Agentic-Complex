// A library without characters: the character page is one 导入… button (with 导入文件夹 beside it where the open panel takes
// files or a folder, not both), and an import reads the roster again.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { setNavRouter } from '../../src/shell/nav';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

it('shows only the import button and reads the roster again after an import', async () => {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const list = vi.spyOn(bridge.character, 'list').mockResolvedValue([]);
  const run = vi.spyOn(bridge.character, 'import').mockImplementation((async (request: { step: string }) =>
    request.step === 'inspect'
      ? { ok: true, task: 't', files: [], packages: [{ index: 0, source: '/p/a', file: 'a', id: 'a', name: '甲', incomingVersion: '1.0.0', installedVersion: null, relation: 'new', installedImports: { outfits: 0, motions: 0 } }] }
      : { ok: true, results: [{ index: 0, source: '/p/a', name: '甲', id: 'a', outcome: 'installed' }] }) as never);
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const region = await screen.findByRole('region', { name: '当前无可用角色' });
  const button = within(region).getByRole('button', { name: '导入…' });
  expect(region.textContent).toBe('当前无可用角色导入…');
  expect(within(region).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(/读取角色目录失败/)).toBeNull();
  const reads = list.mock.calls.length;
  await act(async () => void fireEvent.click(button));
  // A single new package is shown before it installs.
  const dialog = await screen.findByRole('dialog', { name: '导入「甲」' });
  expect(run).toHaveBeenCalledTimes(1);
  await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: '导入' })));
  expect(run).toHaveBeenLastCalledWith({ step: 'start', task: 't', items: [{ index: 0, replace: false }] });
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
});

it('offers a folder where the open panel cannot take files and folders at once', async () => {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true, capabilities: { filesOrFolderPicker: false } });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.character, 'list').mockResolvedValue([]);
  const run = vi.spyOn(bridge.character, 'import').mockResolvedValue({ ok: false, reason: 'cancelled' } as never);
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const region = await screen.findByRole('region', { name: '当前无可用角色' });
  await act(async () => void fireEvent.click(within(region).getByRole('button', { name: '导入文件夹' })));
  await waitFor(() => expect(run).toHaveBeenCalledWith({ step: 'inspect', folder: true }, undefined));
});
