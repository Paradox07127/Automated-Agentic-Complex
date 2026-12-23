import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MmdEntry, MotionPlaylist } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { useSetlist } from '../../src/pages/mmd/useSetlist';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { pluginsReset, setPlugins } from './plugins';

let bridge: AgenticComplexBridge;
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const DANCE: MmdEntry = {
  id: 'mmd_a', title: '舞蹈甲', durationS: 12.5, hasBgm: true, hasCamera: true, hasFace: false, project: null, role: null, createdAt: '',
  characters: [{ id: 'si', state: 'baked', reason: null }],
};
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [DANCE] });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  localStorage.removeItem('ef.devMode');
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

async function mount(search = '') {
  const router = createRouter({ routeTree: createRootRoute({ component: () => <MmdPage shell={SHELL} /> }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <div data-preview-layer="" />
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: '舞蹈库' });
}

describe('舞蹈 page', () => {
  it('stops the stage preview while the desktop plays the same dance, whose music would sound twice', async () => {
    const listeners = new Set<(p: ActionProgress | null) => void>();
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
    const hide = vi.spyOn(bridge.avatar.preview, 'hide');
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await act(async () => listeners.forEach((l) => l({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false })));
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '停止桌面播放' })).toBeTruthy();
  });

  it('plays one dance on the desktop at the speed picked, and a loop of it can be stopped', async () => {
    const play = vi.spyOn(bridge.avatar, 'playAction');
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    await mount();
    await click(within(await screen.findByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' }));
    await click(within(screen.getByRole('radiogroup', { name: '播放速度' })).getByRole('radio', { name: '2×' }));
    await click(screen.getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenCalledWith('mmd_a', 2, { loop: true });
    await click(await screen.findByRole('button', { name: '停止桌面播放' }));
    expect(stop).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '桌面播放' })).toBeTruthy();
  });

  it.each([[false], [true]])('shows how a dance was mapped and cut only in developer mode (%s)', async (dev) => {
    setDevMode(dev);
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({
      ok: true,
      detail: { id: 'mmd_a', source: 'a.vmd', face: { mapped: ['あ'], unmapped: [], blinkFromDance: true }, camera: { cuts: [3, 6], fovDeg: [12, 40] }, bgm: { name: 'a.wav', offsetS: 0.5 }, lanes: null },
    } as unknown as Awaited<ReturnType<typeof bridge.mmd.detail>>);
    await mount();
    const facts = (await screen.findByText(/沿用舞蹈眨眼/)).parentElement!.textContent!;
    expect(facts).toContain('0.50 s');
    for (const figure of ['表情已映射', '次切镜', '视场角']) expect(facts.includes(figure)).toBe(dev);
  });

  it('删除 says every character loses the dance and deletes only once confirmed', async () => {
    const remove = vi.spyOn(bridge.character, 'removeMotion');
    await mount();
    const key = await screen.findByRole('button', { name: '删除…' });
    await waitFor(() => expect(key.getAttribute('aria-disabled')).toBeNull());
    await click(key);
    const dialog = screen.getByRole('dialog', { name: '删除动作' });
    expect(dialog.textContent).toContain('所有角色');
    expect(remove).not.toHaveBeenCalled();
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'mmd_a');
  });

  it('with 舞蹈 off reads no dance and scans no dropped file', async () => {
    setPlugins({ [pluginKey('dance')]: false });
    const scan = vi.spyOn(bridge.mmd, 'scan');
    await mount('&drop=tok');
    await screen.findByRole('button', { name: '前往开启' });
    expect(bridge.mmd.list).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });
});

describe('演出列表 on disk', () => {
  const IDS = ['mmd_a', 'mmd_b'];
  const LIST: MotionPlaylist = { items: IDS, loop: 'off', speed: 1 };
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((r, j) => ((resolve = r), (reject = j)));
    return { promise, resolve, reject };
  }

  it('is not written before it is read', async () => {
    const read = deferred<MotionPlaylist>();
    vi.spyOn(bridge.character, 'getPlaylist').mockReturnValue(read.promise);
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    const { result } = renderHook(() => useSetlist('si', IDS, true));
    await act(async () => result.current.put(['mmd_b']));
    expect(set).not.toHaveBeenCalled();
    await act(async () => read.resolve(LIST));
    expect(result.current.items).toEqual(IDS);
  });

  it('takes one edit at a time, the newest last, and shows the list on disk once a save fails', async () => {
    vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue(LIST);
    const first = deferred<{ ok: true }>();
    const second = deferred<{ ok: true }>();
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useSetlist('si', IDS, true));
    await act(async () => {});
    await act(async () => result.current.move(0, 1));
    await act(async () => result.current.setModes({ speed: 1, loop: 'all' }));
    await act(async () => result.current.setModes({ speed: 2, loop: 'all' }));
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => first.reject({ code: 'failed' }));
    expect(result.current.items).toEqual(['mmd_b', 'mmd_a']);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'all', speed: 2 });
    await act(async () => second.reject({ code: 'failed' }));
    expect(result.current).toMatchObject({ items: IDS, modes: { speed: 1, loop: 'off' } });
  });
});
