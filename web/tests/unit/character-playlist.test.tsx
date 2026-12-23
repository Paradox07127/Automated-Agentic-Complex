import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAction } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';

let bridge: AgenticComplexBridge;

const MMD: AvatarAction[] = [
  { id: 'mmd_a', label: '舞蹈甲', enabled: true, section: 'idle', durationS: 12, playable: true, media: { bgm: true, face: true, camera: false } },
  { id: 'mmd_b', label: '舞蹈乙', enabled: true, section: 'idle', durationS: 9, playable: true },
];

function install(extra: AvatarAction[]) {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const real = bridge.avatar.actions.bind(bridge.avatar);
  vi.spyOn(bridge.avatar, 'actions').mockImplementation(async () => [...(await real()), ...extra.map((a) => ({ ...a }))]);
}

const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };

async function mount() {
  const root = createRootRoute({ component: () => <MmdPage shell={SHELL} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: '舞蹈库' });
  await act(async () => {});
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const press = (el: Element, key: string, opts: Partial<KeyboardEventInit> = {}) => act(async () => void fireEvent.keyDown(el, { key, ...opts }));
const row = (id: string) => document.querySelector(`[data-playlist-row="${id}"]`) as HTMLElement;
const list = () => screen.findByRole('region', { name: '演出列表' });
const add = (id: string) => click(within(document.querySelector(`[data-mmd="${id}"]`) as HTMLElement).getByRole('button', { name: '加入演出列表' }));
// The library entries of her two dances, baked for her.
const LIBRARY = MMD.map((a) => ({ id: a.id, title: a.label, durationS: a.durationS ?? 0, hasBgm: false, hasCamera: false, hasFace: false, project: null, role: null, createdAt: '', characters: [{ id: 'si', state: 'baked' as const, reason: null }] }));

beforeEach(() => {
  install(MMD);
  vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: LIBRARY });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('MMD list', () => {
  it('lets the speed and the repeat be picked before the first dance is added', async () => {
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    await mount();
    await click(within(await list()).getByRole('radio', { name: '单曲' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: [], loop: 'one', speed: 1 });
  });

  it('stops the list from its one key', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    const stop = vi.spyOn(bridge.avatar, 'stopPlaylist');
    vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: true, index: 1, id: 'mmd_b' });
    await mount();
    await click(await within(await list()).findByRole('button', { name: /停止/ }));
    expect(stop).toHaveBeenCalled();
  });

  it('starts the list only once the edits made just before are saved', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    const writes: Array<() => void> = [];
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockImplementation(() => new Promise((r) => writes.push(() => r({ ok: true }))));
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_b')).not.toBeNull());
    await click(within(row('mmd_b')).getByRole('button', { name: '前移' }));
    await click(within(within(await list()).getByRole('radiogroup', { name: '播放速度' })).getByRole('radio', { name: '2×' }));
    await click(within(await list()).getByRole('button', { name: /连播/ }));
    expect(play).not.toHaveBeenCalled();
    await act(async () => writes[0]!());
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'off', speed: 2 });
    expect(play).not.toHaveBeenCalled();
    await act(async () => writes[1]!());
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('keeps the dances of the one list she does not have: not drawn, left in place by her edits', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_x', 'mmd_a', 'mmd_y', 'mmd_b'], loop: 'off', speed: 1 });
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_b')).not.toBeNull());
    expect(row('mmd_x')).toBeNull();
    expect(row('mmd_a').querySelector('[data-lead]')!.textContent).toBe('1');
    expect(row('mmd_b').querySelector('[data-lead]')!.textContent).toBe('2');
    await press(row('mmd_b'), 'ArrowLeft', { altKey: true });
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_x', 'mmd_b', 'mmd_y', 'mmd_a'], loop: 'off', speed: 1 });
    await press(row('mmd_a'), 'Delete');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_x', 'mmd_b', 'mmd_y'], loop: 'off', speed: 1 });
    await add('mmd_a');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_x', 'mmd_b', 'mmd_y', 'mmd_a'], loop: 'off', speed: 1 });
    await click(within(within(await list()).getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '全部' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_x', 'mmd_b', 'mmd_y', 'mmd_a'], loop: 'all', speed: 1 });
  });
});
