import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { useMmdImport } from '../../src/pages/mmd/useMmdImport';

let bridge: AgenticComplexBridge;
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

/** The dance page with 导入 MMD's sheet open. */
async function open() {
  const router = createRouter({ routeTree: createRootRoute({ component: () => <MmdPage shell={SHELL} /> }), history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByRole('button', { name: '导入 MMD…' }).getAttribute('aria-disabled')).toBeNull());
  await click(screen.getByRole('button', { name: '导入 MMD…' }));
  return within(await screen.findByRole('dialog', { name: '导入 MMD' }));
}

it('imports the bodies ticked with the names, camera and music offset chosen, then changes the music of the new dance', async () => {
  const imp = vi.spyOn(bridge.mmd, 'importScan');
  const sheet = await open();
  await click(sheet.getAllByRole('checkbox')[1]!);
  fireEvent.change(sheet.getByRole('textbox', { name: '舞蹈名称' }), { target: { value: ' サンプル ' } });
  await click(sheet.getByRole('button', { name: '镜头' }));
  await click(within(screen.getByRole('listbox', { name: '镜头' })).getByRole('option', { name: '无' }));
  fireEvent.change(sheet.getByRole('textbox', { name: '音乐偏移' }), { target: { value: '1.25' } });
  await click(sheet.getByRole('button', { name: '导入' }));
  expect(imp).toHaveBeenCalledWith({
    token: 'scan_1', items: [{ body: 0, title: 'サンプル · SampleDancerA' }, { body: 1, title: 'サンプル · SampleDancerB' }],
    face: null, camera: null, audio: 0, bgmStartS: 1.25, project: 'サンプル',
  });
  await waitFor(() => expect(document.querySelector('[data-mmd="mmd_dance_2"]')).not.toBeNull(), { timeout: 4000 });

  const set = vi.spyOn(bridge.mmd, 'setMedia');
  await click(await screen.findByRole('button', { name: '更换音频' }));
  const dialog = within(screen.getByRole('dialog', { name: '更换音频' }));
  fireEvent.change(dialog.getByRole('textbox', { name: '音乐偏移' }), { target: { value: '-0.5' } });
  await click(dialog.getByRole('button', { name: '选择音频' }));
  expect(set).toHaveBeenLastCalledWith('mmd_dance_1', { bgm: 'pick', bgmStartS: -0.5 });
});

it('a scan that answers after 取消 or after the page is gone opens nothing and is dropped', async () => {
  const drop = vi.spyOn(bridge.mmd, 'dropScan');
  const real = bridge.mmd.scan.bind(bridge.mmd);
  for (const end of ['cancel', 'unmount'] as const) {
    let answer!: () => void;
    vi.spyOn(bridge.mmd, 'scan').mockImplementation(async (o) => {
      await new Promise<void>((done) => (answer = done));
      return real(o);
    });
    const hook = renderHook(() => useMmdImport(() => {}));
    act(() => hook.result.current.scan({ folder: false }));
    if (end === 'cancel') act(() => hook.result.current.cancel());
    else hook.unmount();
    await act(async () => answer());
    expect(hook.result.current.pending).toBeNull();
    expect(drop).toHaveBeenCalledTimes(end === 'cancel' ? 1 : 2);
  }
});

it.each(['取消', 'leaving the page'])('the files a scan unpacked are discarded on %s', async (end) => {
  const drop = vi.spyOn(bridge.mmd, 'dropScan');
  const sheet = await open();
  if (end === '取消') await click(sheet.getByRole('button', { name: '取消' }));
  else cleanup();
  expect(drop).toHaveBeenCalledWith('scan_1');
});

it('a dance whose face data was too large to import says so by name', async () => {
  const dance = { id: 'mmd_dance_1', title: '示例舞蹈', durationS: 8, hasBgm: false, format: 'vmd', warnings: ['face_budget'] };
  vi.spyOn(bridge.mmd, 'importScan').mockResolvedValue({ ok: true, actions: [dance] });
  const hook = renderHook(() => useMmdImport(() => {}));
  await act(async () => hook.result.current.confirm({ token: 'scan_1', items: [{ body: 0, title: dance.title }], face: null, camera: null, audio: null, bgmStartS: null, project: '' }));
  expect(hook.result.current.note).toEqual({ ok: true, text: '已导入「示例舞蹈」，有 1 条提示。「示例舞蹈」的表情数据太大，没有导入表情' });
});
