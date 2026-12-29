import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MmdEntry, MotionPlaylist } from '../../src/bridge/protocol';
import type { PreviewPosition } from '../../src/bridge/motionOverrides';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import { useSetlist } from '../../src/pages/mmd/useSetlist';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey } from '../../src/shell/plugins';
import { mountPage } from './mountPage';
import { pluginsReset, setPlugins } from './plugins';

let bridge: AgenticComplexBridge;
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const DANCE: MmdEntry = {
  id: 'mmd_a', title: '舞蹈甲', durationS: 12.5, bgm: { name: 'a.wav', offsetS: null }, vocal: null, stage: null, lyrics: null, hasCamera: true, useCamera: true, ikOff: false, footIk: 'file' as const, importedAt: 0, hasFace: false, project: null, role: null,
  failed: {},
};
const SAVED = { ok: true as const, action: { id: 'mmd_a', title: '舞蹈甲', format: 'vmd', durationS: 12.5, hasBgm: true, warnings: [] } };
const click = (el: Element) => act(async () => void fireEvent.click(el));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((r, j) => ((resolve = r), (reject = j)));
  return { promise, resolve, reject };
}

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [DANCE] });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  setDevMode(true);
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

async function mount(search = '') {
  render(<div data-preview-layer="" />);
  mountPage(() => <MmdPage shell={SHELL} />, `/?still=1${search}`, { toasts: true });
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
    await act(async () => listeners.forEach((l) => l({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false, rate: 1, shiftS: 0 })));
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '停止桌面播放' })).toBeTruthy();
  });

  it('steps by frame and shot, repeats a part, moves the music and changes the speed of the dance on the desktop', async () => {
    let hear: (p: ActionProgress | null) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: true, detail: { id: 'mmd_a', source: null, face: null, camera: { cuts: [3, 8], fovDeg: [12, 40] },
      lanes: { mouth: null, loudness: null }, lyrics: null } });
    const offset = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    const at = (tS: number, paused = true) => act(async () => hear({ id: 'mmd_a', tS, durationS: 12.5, paused, rate: 1, shiftS: 0 }));
    await mount();
    await at(4, false);
    await click(await screen.findByRole('button', { name: '进一帧（.）' }));
    expect(control.mock.calls.slice(-2).map(([c]) => c)).toEqual([{ op: 'pause' }, { op: 'seek', at: 121 / 30 }]);
    await click(screen.getByRole('button', { name: '进一帧（.）' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 122 / 30 });
    await click(screen.getByRole('button', { name: '下一个镜头（↓）' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 8 });

    const part = screen.getByRole('button', { name: '重复一段' });
    await new Promise((r) => setTimeout(r, 450));
    await at(2);
    await click(part);
    await at(5);
    await click(part);
    expect(control).toHaveBeenLastCalledWith({ op: 'loop', part: [2, 5] });
    fireEvent.keyDown(part, { key: '[' });
    expect(control).toHaveBeenLastCalledWith({ op: 'loop', part: null });
    await click(part);
    expect(part.getAttribute('data-set')).toBe('a');

    const field = screen.getByRole('spinbutton', { name: '音乐偏移' });
    await act(async () => void fireEvent.keyDown(field, { key: 'ArrowUp' }));
    await act(async () => void fireEvent.keyDown(field, { key: 'ArrowUp' }));
    const shifts = control.mock.calls.flatMap(([c]) => (c.op === 'shift' ? [c.by] : []));
    expect(shifts).toHaveLength(2);
    expect(shifts[0]! + shifts[1]!).toBeCloseTo(0.1);
    await waitFor(() => expect(offset).toHaveBeenCalledWith('mmd_a', { bgm: { offsetS: 0.1 } }));
    expect(offset).toHaveBeenCalledTimes(1);

    // A save that ends while a later one still waits must not bring back the place before both.
    const saves: ((r: typeof SAVED) => void)[] = [];
    offset.mockImplementation(() => new Promise((done) => void saves.push(done)));
    for (const calls of [2, 3]) {
      await act(async () => void fireEvent.keyDown(field, { key: 'ArrowUp' }));
      await new Promise((r) => setTimeout(r, 450));
      if (calls === 2) expect(offset).toHaveBeenCalledTimes(2);
    }
    await act(async () => saves[0]!(SAVED));
    expect(Number(field.getAttribute('aria-valuenow'))).toBeCloseTo(0.1);

    const speed = screen.getAllByRole('slider', { name: '播放速度' })[0]!;
    await act(async () => void fireEvent.keyDown(speed, { key: 'ArrowLeft' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'rate', rate: 0.95 });
  });

  it('turns, zooms and moves the camera of the preview, and puts it back', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
    const view = vi.spyOn(bridge.avatar.preview, 'view');
    await mount();
    await waitFor(() => expect(document.querySelector('[data-inspect]')).not.toBeNull());
    const grip = document.querySelector<HTMLElement>('[data-inspect]')!;
    grip.setPointerCapture = vi.fn();
    expect(screen.queryByRole('button', { name: '镜头回正' })).toBeNull();
    fireEvent.pointerDown(grip, { pointerId: 1, button: 0, clientX: 500, clientY: 300 });
    fireEvent.pointerMove(grip, { pointerId: 1, clientX: 540, clientY: 300 });
    fireEvent.pointerUp(grip, { pointerId: 1 });
    fireEvent.wheel(grip, { deltaY: -200, clientX: 580, clientY: 400 });
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ turn: 20, zoom: expect.closeTo(Math.exp(-0.3), 5) }));
    await click(screen.getByRole('button', { name: '镜头回正' }));
    await waitFor(() => expect(view).toHaveBeenLastCalledWith(expect.objectContaining({ turn: 0, tilt: 0, zoom: 1, pan: [0, 0] })));
  });

  it('plays a dance again with the music it was just given', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
    const given = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    const before = show.mock.calls.length;
    await click(await screen.findByRole('button', { name: '更换配套文件' }));
    await click(screen.getByRole('button', { name: '选择其他音频' }));
    await click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(given).toHaveBeenCalled());
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(before));
  });

  it('mixes a changed vocal again, and the preview goes on with it from where it was', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 1, volume: 1 } }] });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(() => new Promise((shown) => setTimeout(() => shown(true), 20)));
    const control = vi.spyOn(bridge.avatar.preview, 'control').mockResolvedValue();
    const placed = new Set<(p: PreviewPosition | null) => void>();
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (placed.add(cb), () => void placed.delete(cb)));
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await act(async () => placed.forEach((cb) => cb({ t: 7, duration: 12.5, playing: true, action: 'mmd_a' })));
    const before = show.mock.calls.length;
    control.mockClear();
    await act(async () => void fireEvent.keyDown(screen.getByRole('spinbutton', { name: '音乐偏移' }), { key: 'ArrowUp' }));
    await act(async () => void fireEvent.keyDown(screen.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', { bgm: { offsetS: 0.05 }, vocal: { offsetS: 1, volume: 0.95 } }));
    expect(set).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(control.mock.calls.map(([c]) => c)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]));
  });

  it('goes on from where it was after 更换音频, whose fields stay off until the list has the change', async () => {
    const list = vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 1, volume: 1 } }] });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(() => new Promise((shown) => setTimeout(() => shown(true), 20)));
    const control = vi.spyOn(bridge.avatar.preview, 'control').mockResolvedValue();
    const placed = new Set<(p: PreviewPosition | null) => void>();
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (placed.add(cb), () => void placed.delete(cb)));
    vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await act(async () => placed.forEach((cb) => cb({ t: 7, duration: 12.5, playing: true, action: 'mmd_a' })));
    control.mockClear();
    const read = deferred<Awaited<ReturnType<typeof bridge.mmd.list>>>();
    list.mockReturnValue(read.promise);
    const volume = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: '人声音量' });
    await click(screen.getByRole('button', { name: '更换配套文件' }));
    const dialog = within(screen.getByRole('dialog', { name: '更换配套文件' }));
    fireEvent.keyDown(dialog.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' });
    await click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(control.mock.calls.map(([c]) => c)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]));
    expect([volume().value, volume().disabled]).toEqual(['100', true]);
    await act(async () => read.resolve({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 1, volume: 0.95 } }] }));
    await waitFor(() => expect([volume().value, volume().disabled]).toEqual(['95', false]));
  });

  it('says on the preview that the stage behind her does not show, until a load that shows it', async () => {
    const placed = new Set<(p: PreviewPosition | null) => void>();
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (placed.add(cb), () => void placed.delete(cb)));
    await mount();
    const at = { t: 0, duration: 12.5, playing: false, action: 'mmd_a' };
    await act(async () => placed.forEach((cb) => cb({ ...at, stageError: 'stage.acstage: not a zip' })));
    expect(screen.getByText('场景读不出来，请重新选择').title).toBe('stage.acstage: not a zip');
    await act(async () => placed.forEach((cb) => cb(at)));
    expect(screen.queryByText('场景读不出来，请重新选择')).toBeNull();
  });

  it('shows the lyrics over the preview with the music, whose place, theirs and the switch move or hide them at once', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, bgm: { name: 'a.wav', offsetS: 2 }, vocal: { name: 'v.wav', offsetS: 2, volume: 1 }, lyrics: { name: 'a.lrc', offsetS: null, shown: true } }] });
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: true, detail: { id: 'mmd_a', source: null, face: null, camera: null, lanes: { mouth: null, loudness: null },
      lyrics: { lines: [{ from: 3, to: 5, rows: [{ text: 'あ' }] }, { from: 5, to: 6, rows: [{ text: 'い' }] }] } } });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
    const placed = new Set<(p: PreviewPosition | null) => void>();
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (placed.add(cb), () => void placed.delete(cb)));
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    const line = () => document.querySelector('[data-lyrics] > :not([data-out])')?.textContent;
    const toggle = await screen.findByRole('switch', { name: '显示歌词' });
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await act(async () => placed.forEach((cb) => cb({ t: 2.98, duration: 12.5, playing: false, action: 'mmd_a' })));
    await waitFor(() => expect(line()).toBe('あ'));
    const shows = show.mock.calls.length, field = screen.getByRole('spinbutton', { name: '歌词偏移' });
    await act(async () => void fireEvent.keyDown(field, { key: 'ArrowUp' }));
    expect(line()).toBe('い');
    await click(toggle);
    expect(line()).toBeUndefined();
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', { bgm: { offsetS: 2 }, vocal: { offsetS: 2, volume: 1 }, lyrics: { offsetS: 0.05, shown: false } }));
    expect(show.mock.calls.length, 'the sound is as it was').toBe(shows);
  });

  it('goes back to where it was when a second change comes before the preview shows the first', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 1, volume: 1 } }] });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const placed = new Set<(p: PreviewPosition | null) => void>();
    const place = (p: PreviewPosition | null) => placed.forEach((cb) => cb(p));
    vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (placed.add(cb), () => void placed.delete(cb)));
    const shows: (() => void)[] = [];
    vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(() => new Promise((shown) => (place(null), shows.push(() => shown(true)))));
    const control = vi.spyOn(bridge.avatar.preview, 'control').mockResolvedValue();
    vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: '人声音量' })).toBeTruthy());
    await act(async () => shows.forEach((shown) => shown()));
    await act(async () => place({ t: 7, duration: 12.5, playing: true, action: 'mmd_a' }));
    control.mockClear();
    for (const _ of [1, 2]) {
      const before = shows.length;
      await act(async () => void fireEvent.keyDown(screen.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' }));
      await waitFor(() => expect(shows.length).toBeGreaterThan(before));
      // A load stands at its first frame before it shows.
      await act(async () => place({ t: 0, duration: 12.5, playing: false, action: 'mmd_a' }));
    }
    await act(async () => shows.forEach((shown) => shown()));
    expect(control.mock.calls.map(([c]) => c)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]);
  });

  it('opens 更换音频 on the volume just typed, and saves its change after that one', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 1, volume: 1 } }] });
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    const volume = await screen.findByRole('spinbutton', { name: '人声音量' });
    await act(async () => void (fireEvent.focus(volume), fireEvent.change(volume, { target: { value: '50' } }), fireEvent.blur(volume)));
    await click(screen.getByRole('button', { name: '更换配套文件' }));
    const dialog = within(screen.getByRole('dialog', { name: '更换配套文件' }));
    expect(dialog.getByRole<HTMLInputElement>('spinbutton', { name: '人声音量' }).value).toBe('50');
    fireEvent.change(dialog.getByRole('textbox', { name: '人声偏移' }), { target: { value: '2' } });
    await click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(set.mock.calls.map(([, m]) => m.vocal)).toEqual([{ offsetS: 1, volume: 0.5 }, { offsetS: 2, volume: 0.5 }]));
  });

  it('plays one dance on the desktop at the speed picked, and a loop of it can be stopped', async () => {
    const play = vi.spyOn(bridge.avatar, 'playAction');
    const stop = vi.spyOn(bridge.avatar, 'stopAction');
    await mount();
    const bar = within(await screen.findByRole('group', { name: '桌面演出' }));
    await click(within(bar.getByRole('radiogroup', { name: '播放方式' })).getByRole('radio', { name: '循环' }));
    await act(async () => void fireEvent.keyDown(bar.getByRole('slider', { name: '播放速度' }), { key: 'End' }));
    await click(screen.getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenCalledWith('mmd_a', 2, { loop: true });
    await click(await screen.findByRole('button', { name: '停止桌面播放' }));
    expect(stop).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: '桌面播放' })).toBeTruthy();
  });

  it.each([[false], [true]])('shows how a dance was mapped and cut only in developer mode (%s)', async (dev) => {
    setDevMode(dev);
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, bgm: { name: 'a.wav', offsetS: 0.5 } }] });
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({
      ok: true,
      detail: { id: 'mmd_a', source: 'a.vmd', face: { mapped: ['あ'], blinkFromDance: true }, camera: { cuts: [3, 6], fovDeg: [12, 40] }, lanes: null },
    } as unknown as Awaited<ReturnType<typeof bridge.mmd.detail>>);
    await mount();
    const facts = (await screen.findByText(/沿用舞蹈眨眼/)).parentElement!.textContent!;
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: '音乐偏移' }).value).toBe('0.50');
    for (const figure of ['表情已映射', '次切镜', '视场角']) expect(facts.includes(figure)).toBe(dev);
  });

  it('删除 says every character loses the dance, deletes only once confirmed, and its notice brings the dance back', async () => {
    const remove = vi.spyOn(bridge.mmd, 'remove'), restore = vi.spyOn(bridge.mmd, 'restore');
    await mount();
    const key = await screen.findByRole('button', { name: '删除…' });
    await waitFor(() => expect(key.getAttribute('aria-disabled')).toBeNull());
    await click(key);
    const dialog = screen.getByRole('dialog', { name: '删除动作' });
    expect(dialog.textContent).toContain('所有角色');
    expect(remove).not.toHaveBeenCalled();
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('mmd_a');
    await click(await screen.findByRole('button', { name: '撤销' }));
    expect(restore).toHaveBeenCalledWith('mmd_a');
  });

  it('can put all 2000 dances in the show while both lists draw only the rows in reach', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: Array.from({ length: 2000 }, (_, i) => ({ ...DANCE, id: `mmd_${i}`, title: `舞蹈 ${i}` })) });
    await mount();
    const list = await screen.findByRole('list', { name: '舞蹈' });
    expect(list.querySelectorAll('[data-mmd]').length).toBeLessThan(60);
    const all = screen.getByRole('button', { name: '全部加入演出列表' });
    await waitFor(() => expect(all.hasAttribute('aria-disabled')).toBe(false));
    await click(all);
    const saved = await bridge.character.getPlaylist('si');
    expect(saved.items).toHaveLength(2000);
    expect(saved.items.at(-1)).toBe('mmd_1999');
    expect(document.querySelectorAll('[data-playlist-row]').length).toBeLessThan(60);
    fireEvent.change(screen.getByLabelText('搜索舞蹈'), { target: { value: '舞蹈 1987' } });
    await waitFor(() => expect([...list.querySelectorAll('[data-mmd]')].map((r) => r.getAttribute('aria-label'))).toEqual(['舞蹈 1987']));
  });

  it('a dance that cannot be made for her says why and offers neither play nor the setlist; another character is not told', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, failed: { si: 'missing_bones' } }, { ...DANCE, id: 'mmd_b', title: '舞蹈乙', failed: { cedar: 'missing_bones' } }] });
    const detail = vi.spyOn(bridge.mmd, 'detail');
    await mount();
    const row = await screen.findByRole('group', { name: '舞蹈甲' });
    expect(row.hasAttribute('data-failed')).toBe(true);
    expect(within(row).queryByRole('button', { name: '加入演出列表' })).toBeNull();
    expect(screen.queryByRole('button', { name: '桌面播放' })).toBeNull();
    expect(detail).not.toHaveBeenCalled();
    expect(within(screen.getByRole('group', { name: '舞蹈乙' })).getByRole('button', { name: '加入演出列表' })).toBeTruthy();
  });

  it('says when the preview is preparing a dance and when Dance was switched off', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const making = deferred<boolean>();
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (r) => r.stage ? making.promise : true);
    let tell!: Parameters<typeof bridge.mmd.onBake>[0];
    vi.spyOn(bridge.mmd, 'onBake').mockImplementation((cb) => ((tell = cb), () => {}));
    await mount();
    await screen.findByRole('group', { name: '舞蹈甲' });
    await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ stage: true })));
    await act(async () => tell([{ id: 'mmd_a', fraction: 0.4 }]));
    expect(screen.getByText(/^首次播放/)).toBeTruthy();
    await act(async () => tell([]));
    expect(screen.queryByText(/^首次播放/)).toBeNull();
    await act(async () => making.reject({ code: 'plugin_off' }));
    expect(await screen.findByText(/已关闭.*舞蹈/)).toBeTruthy();
  });

  it('a long wait for a dance being made is not told a second time as a slow read', async () => {
    let tell!: Parameters<typeof bridge.mmd.onBake>[0];
    vi.spyOn(bridge.mmd, 'onBake').mockImplementation((cb) => ((tell = cb), () => {}));
    vi.spyOn(bridge.mmd, 'detail').mockReturnValue(new Promise(() => {}));
    const slow = () => /仍在读取/.test(document.body.textContent!);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await mount();
      await screen.findByRole('group', { name: '舞蹈甲' });
      await act(async () => tell([{ id: 'mmd_a', fraction: 0.4 }]));
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      expect(slow()).toBe(false);
      await act(async () => tell([]));
      await act(() => vi.advanceTimersByTimeAsync(12_000));
      expect(slow()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('brings a dance picked out of sight, as an import does, into the list’s view', async () => {
    const seen: (string | undefined)[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { seen.push(this.dataset.mmd); });
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [DANCE, { ...DANCE, id: 'mmd_b', title: '舞蹈乙' }] });
    await mount();
    await click(within(await screen.findByRole('group', { name: '舞蹈乙' })).getByRole('button', { name: /舞蹈乙/ }));
    expect(seen.at(-1)).toBe('mmd_b');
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
  const playable = new Set(IDS);
  const LIST: MotionPlaylist = { items: IDS, loop: 'off', speed: 1 };

  it('is not written before it is read', async () => {
    const read = deferred<MotionPlaylist>();
    vi.spyOn(bridge.character, 'getPlaylist').mockReturnValue(read.promise);
    const set = vi.spyOn(bridge.character, 'setPlaylist');
    const { result } = renderHook(() => useSetlist('si', playable, true, async () => {}));
    await act(async () => result.current.put(['mmd_b']));
    expect(set).not.toHaveBeenCalled();
    await act(async () => read.resolve(LIST));
    expect(result.current.items).toEqual(IDS);
  });

  it('keeps the latest edit and restores the saved show without playing it when that edit fails', async () => {
    vi.spyOn(bridge.character, 'getPlaylist').mockResolvedValue(LIST);
    const first = deferred<{ ok: true }>();
    const second = deferred<{ ok: true }>();
    const set = vi.spyOn(bridge.character, 'setPlaylist').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const play = vi.spyOn(bridge.avatar, 'playPlaylist').mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useSetlist('si', playable, true, async () => {}));
    await act(async () => {});
    await act(async () => result.current.move(0, 1));
    await act(async () => result.current.setModes({ speed: 1, loop: 'all' }));
    await act(async () => result.current.setModes({ speed: 2, loop: 'all' }));
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => first.reject({ code: 'failed' }));
    expect(result.current.items).toEqual(['mmd_b', 'mmd_a']);
    expect(set).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenLastCalledWith('si', { items: ['mmd_b', 'mmd_a'], loop: 'all', speed: 2 });
    await act(async () => result.current.toggle());
    await act(async () => second.reject({ code: 'failed' }));
    expect(result.current).toMatchObject({ items: IDS, modes: { speed: 1, loop: 'off' } });
    expect(play).not.toHaveBeenCalled();
    await act(async () => result.current.toggle());
    expect(play).toHaveBeenCalled();
  });
});
