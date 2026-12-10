// A library without characters: the character page is one 导入角色 button (with 导入文件夹 beside it where the open panel takes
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
  // The check finds one new package, which installs without a confirm.
  const importPackage = vi.spyOn(bridge.character, 'importPackage').mockImplementation((async (request: { step: string }) =>
    request.step === 'check'
      ? { ok: true, token: 't', candidates: [{ index: 0, source: '/p/a', file: 'a', id: 'a', name: '甲', incomingVersion: '1.0.0', installedVersion: null, relation: 'new' }] }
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
  const button = within(region).getByRole('button', { name: '导入角色' });
  expect(region.textContent).toBe('当前无可用角色导入角色');
  expect(within(region).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(/读取角色目录失败/)).toBeNull();
  const reads = list.mock.calls.length;
  await act(async () => void fireEvent.click(button));
  await waitFor(() => expect(importPackage).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads));
});

it('offers a folder where the open panel cannot take files and folders at once', async () => {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true, capabilities: { filesOrFolderPicker: false } });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.character, 'list').mockResolvedValue([]);
  const importPackage = vi.spyOn(bridge.character, 'importPackage').mockResolvedValue({ ok: false, reason: 'cancelled' } as never);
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
  await waitFor(() => expect(importPackage).toHaveBeenCalledWith(expect.objectContaining({ step: 'check', folder: true })));
});
