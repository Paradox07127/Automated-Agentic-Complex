// The MMD page's MMD list (character.getPlaylist/setPlaylist, avatar.playPlaylist/playlistState) and the speed lock read from AvatarAction.media.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAction } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { toast as pushToast } from '../../src/shell/toast';
import { isDisabled } from './dom';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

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

const SHELL: MmdShell = { pending: null, onPick: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };

/** The MMD page by default; 角色's 动作 pane with `'&pane=motion'`. */
async function mount(search = '') {
  const root = createRootRoute({ component: search ? CharacterPage : () => <MmdPage shell={SHELL} /> });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await (search ? screen.findByRole('navigation', { name: '角色分区' }) : screen.findByRole('region', { name: '舞蹈库' }));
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
  it('is not drawn when the character has no MMD action', async () => {
    install([]);
    await mount();
    expect(screen.queryByRole('region', { name: '演出列表' })).toBeNull();
    expect(document.querySelector('[data-playlist-row]')).toBeNull();
  });

  it('numbers the dances in her order and saves adds from the library, moves, removals and the loop mode', async () => {
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    await mount();
    await list();
    await waitFor(() => expect(document.querySelector('[data-mmd="mmd_b"]')).not.toBeNull());
    await add('mmd_a');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a'], loop: 'off', speed: 1 });
    await add('mmd_b');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    expect(row('mmd_a').querySelector('[data-lead]')!.textContent).toBe('1');
    expect(row('mmd_b').querySelector('[data-lead]')!.textContent).toBe('2');
    expect(row('mmd_a').textContent).toContain('舞蹈甲');
    expect(within(row('mmd_a')).getByRole('button', { name: '前移' }).getAttribute('aria-disabled')).toBe('true');
    await click(within(row('mmd_b')).getByRole('button', { name: '前移' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'off', speed: 1 });
    await click(within(screen.getByRole('radiogroup', { name: '循环' })).getByRole('radio', { name: '全部' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'all', speed: 1 });
    await click(within(screen.getByRole('radiogroup', { name: '连播速度' })).getByRole('radio', { name: '2×' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'all', speed: 2 });
    await click(within(row('mmd_a')).getByRole('button', { name: '移出' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b'], loop: 'all', speed: 2 });
    expect(row('mmd_a')).toBeNull();
  });

  it('carries a long dance name in full on its card, where the line cuts it', async () => {
    const long = '一支名字很长很长很长很长很长很长很长很长很长很长很长很长的舞蹈';
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: LIBRARY.map((e) => (e.id === 'mmd_a' ? { ...e, title: long } : e)) });
    vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue({ items: ['mmd_a'], loop: 'off', speed: 1 });
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_a')).not.toBeNull());
    expect(within(row('mmd_a')).getByTitle(long).textContent).toBe(long);
  });

  it('moves a card with Alt+← / Alt+→, removes it with Delete, and moves it by dragging', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_b')).not.toBeNull());
    await press(row('mmd_b'), 'ArrowLeft', { altKey: true });
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'off', speed: 1 });
    await press(row('mmd_b'), 'ArrowRight', { altKey: true });
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    await act(async () => void fireEvent.dragStart(row('mmd_b'), { dataTransfer: { effectAllowed: '' } }));
    await act(async () => void fireEvent.drop(row('mmd_a')));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'off', speed: 1 });
    await press(row('mmd_a'), 'Delete');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b'], loop: 'off', speed: 1 });
  });

  it('reads and writes the list of the character it shows, and puts a list refused after a switch back', async () => {
    const get = vi.spyOn(bridge.character, 'getPlaylist');
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockRejectedValueOnce({ code: 'character_changed', detail: '角色刚换过，这次没有改' });
    await mount();
    await list();
    await waitFor(() => expect(document.querySelector('[data-mmd="mmd_a"]')).not.toBeNull());
    expect(get).toHaveBeenCalledWith('si');
    await add('mmd_a');
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_a'], loop: 'off', speed: 1 });
    await waitFor(() => expect(row('mmd_a')).toBeNull());
    expect(vi.mocked(pushToast)).toHaveBeenLastCalledWith('保存演出列表失败：角色状态已变更，刷新后重试', { severity: 'danger' });
  });

  it('plays and stops the list from one key and marks the card playing now', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    const stop = vi.spyOn(bridge.avatar, 'stopPlaylist');
    const state = vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: true, index: 1, id: 'mmd_b' });
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_b').getAttribute('aria-current')).toBe('true'));
    expect(row('mmd_a').getAttribute('aria-current')).toBeNull();
    expect(within(await list()).queryByRole('button', { name: /连播/ })).toBeNull();
    state.mockResolvedValue({ playing: false, index: null, id: null });
    await click(within(await list()).getByRole('button', { name: /停止/ }));
    expect(stop).toHaveBeenCalled();
    await waitFor(() => expect(row('mmd_b').getAttribute('aria-current')).toBeNull());
    await click(within(await list()).getByRole('button', { name: /连播/ }));
    expect(play).toHaveBeenCalled();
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
    await click(within(screen.getByRole('radiogroup', { name: '循环' })).getByRole('radio', { name: '全部' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_x', 'mmd_b', 'mmd_y', 'mmd_a'], loop: 'all', speed: 1 });
  });

  it('numbers the card playing now in her dances, not in the whole list', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_x', 'mmd_a', 'mmd_y', 'mmd_b'], loop: 'off', speed: 1 });
    vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: true, index: 3, id: 'mmd_b' });
    await mount();
    await list();
    await waitFor(() => expect(row('mmd_b').getAttribute('aria-current')).toBe('true'));
    expect(row('mmd_b').querySelector('[data-lead]')!.textContent).toBe('2');
  });

  it('cannot start an empty list', async () => {
    await mount();
    const key = within(await list()).getByRole('button', { name: /连播/ }) as HTMLButtonElement;
    // Until her list is read the key says it is being read.
    await waitFor(() => expect(key.title).toBe('请先将舞蹈加入列表'));
    expect(isDisabled(key)).toBe(true);
  });
});

describe('speed lock reads media', () => {
  const speeds = () => within(screen.getByRole('radiogroup', { name: '播放速度' })).getAllByRole('radio') as HTMLButtonElement[];

  it('a BGM action with media plays at 2×; one without media that the import list says has BGM stays at 1×', async () => {
    // Not `mmd_` ids: the 动作 table leaves the shared MMD dances out.
    install([{ ...MMD[0]!, id: 'dance_a' }, { id: 'vmd_old', label: '旧舞蹈', enabled: true, section: 'idle', durationS: 8, playable: true }]);
    vi.spyOn(bridge.character, 'listImportedMotions').mockResolvedValue({
      ok: true,
      motions: [{ id: 'vmd_old', clip: 'imported_vmd_old', title: '旧舞蹈', format: 'vmd', durationS: 8, hasBgm: true, createdAt: null, warnings: [] }],
    });
    await mount('&pane=motion');
    await screen.findAllByText('点头附和');
    const mmd = document.querySelector('[data-motion="dance_a"]')!;
    expect(mmd.textContent).toContain('背景音乐');
    expect(mmd.textContent).toContain('表情');
    expect(mmd.textContent).not.toContain('相机');
    await click(within(mmd as HTMLElement).getByRole('button', { pressed: false }));
    expect(speeds().find((r) => r.textContent === '2×')!.disabled).toBe(false);
    await click(document.querySelector('[data-motion="vmd_old"] button')!);
    await waitFor(() => expect(speeds().every((r) => r.disabled)).toBe(true));
    expect(speeds().find((r) => r.textContent === '1×')!.getAttribute('aria-checked')).toBe('true');
  });
});
