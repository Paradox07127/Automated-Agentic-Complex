import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAction } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { mountPage } from './mountPage';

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
  mountPage(() => <MmdPage shell={SHELL} />);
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
    await click(within(await list()).getByRole('radio', { name: '随机' }));
    expect(set).toHaveBeenLastCalledWith('si', { items: [], loop: 'shuffle', speed: 1 });
  });

  it('stops the list from its one key', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    const stop = vi.spyOn(bridge.avatar, 'stopPlaylist');
    vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: true, index: 1, id: 'mmd_b', resume: null });
    await mount();
    await click(await within(await list()).findByRole('button', { name: /停止/ }));
    expect(stop).toHaveBeenCalled();
  });

  it('goes on from the dance a stopped show left, or from the start', async () => {
    await bridge.character.setPlaylist('si', { items: ['mmd_x', 'mmd_a', 'mmd_b'], loop: 'off', speed: 1 });
    vi.spyOn(bridge.avatar, 'playlistState').mockResolvedValue({ playing: false, index: null, id: null, resume: 'mmd_b' });
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    await mount();
    const band = within(await list());
    await click(await band.findByRole('button', { name: '继续第 2 支' }));
    expect(play).toHaveBeenLastCalledWith({ resume: true });
    await click(band.getByRole('button', { name: '从头连播' }));
    expect(play).toHaveBeenLastCalledWith();
    // Its dance taken out, there is nothing to go on with.
    await press(row('mmd_b'), 'Delete');
    expect(band.queryByRole('button', { name: /继续/ })).toBeNull();
    expect(band.getByRole('button', { name: '连播' })).toBeTruthy();
  });

  it('adds every dance the search shows that she can play and the list lacks, in one save', async () => {
    const more = ['乙一', '乙二', '乙三'].map((label, i) => ({ ...MMD[1]!, id: `mmd_b${i}`, label }));
    install([...MMD, ...more]);
    const baked = (a: AvatarAction, state: 'baked' | 'pending') => ({ ...LIBRARY[0]!, id: a.id, title: a.label, characters: [{ id: 'si', state, reason: null }] });
    const late = { ...MMD[1]!, id: 'mmd_late', label: '乙四' };
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [...LIBRARY, ...more.map((a) => baked(a, 'baked')), baked(late, 'pending')] });
    await bridge.character.setPlaylist('si', { items: ['mmd_b1'], loop: 'off', speed: 1 });
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    await mount();
    await waitFor(() => expect(row('mmd_b1')).not.toBeNull());
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索舞蹈' }), { target: { value: '乙' } }));
    await click(screen.getByRole('button', { name: '全部加入演出列表' }));
    expect(set).toHaveBeenCalledExactlyOnceWith('si', { items: ['mmd_b1', 'mmd_b', 'mmd_b0', 'mmd_b2'], loop: 'off', speed: 1 });
    expect(screen.queryByRole('button', { name: '全部加入演出列表' })).toBeNull();
  });

  it('adds the dances of the import that just finished from its result', async () => {
    vi.mocked(bridge.mmd.list).mockRestore();
    await mount();
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    // The import key as if a folder of songs was picked.
    const scan = bridge.mmd.scan.bind(bridge.mmd);
    vi.spyOn(bridge.mmd, 'scan').mockImplementation(() => scan({ folder: true }));
    await click(await screen.findByRole('button', { name: '导入 MMD…' }));
    await click(within(await screen.findByRole('dialog', { name: '导入 MMD' })).getByRole('button', { name: /^导入 \d+ 支$/ }));
    const result = await screen.findByText(/已导入 \d+ 支舞蹈/, {}, { timeout: 5000 });
    const made = (await bridge.mmd.list() as { entries: { id: string }[] }).entries.map((e) => e.id).filter((id) => id.startsWith('mmd_dance_'));
    expect(made.length).toBeGreaterThan(1);
    const line = within(result.closest('[data-motion-import]')!.parentElement!);
    await click(await line.findByRole('button', { name: '加入演出列表' }));
    expect(set.mock.lastCall![1].items).toEqual(made);
    expect(line.queryByRole('button', { name: '加入演出列表' })).toBeNull();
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
