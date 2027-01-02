import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, MmdEntry } from '../../src/bridge/protocol';
import type { PreviewPosition } from '../../src/bridge/motionOverrides';
import { EMPTY_DANCES, type DancesState, type DanceView } from '../../../protocol/ui-bridge/dances.mts';
import type { PlayControl } from '../../../protocol/ui-bridge/motion.mts';
import { PLAY_REFUSED } from '../../src/features/character/labels';
import { MmdPage, type MmdShell } from '../../src/pages/mmd/Page';
import type { DanceSound } from '../../src/pages/mmd/useSound';
import { pluginKey } from '../../src/shell/plugins';
import { isDisabled, whyOff } from './dom';
import { mountPage } from './mountPage';
import { pluginsReset, setPlugins } from './plugins';
import { shelf } from './shelfStandIn';

let bridge: AgenticComplexBridge;
vi.mock('../../src/pages/mmd/Shelf', () => import('./shelfStandIn'));
const SHELL: MmdShell = { pending: null, onPick: vi.fn(), onImport: vi.fn(), sw: { phase: 'idle' }, onRetry: vi.fn(), onDismiss: vi.fn() };
const DANCE: MmdEntry = {
  id: 'mmd_a', title: '舞蹈甲', durationS: 12.5, bgm: { name: 'a.wav', offsetS: null }, vocal: null, stage: null, lyrics: null, hasCamera: true, useCamera: true, ikOff: false, footIk: 'file' as const, trim: null, faceWeight: 1, marks: [], importedAt: 0, hasFace: false, project: null, role: null,
  failed: {},
};
const SAVED = { ok: true as const, action: { id: 'mmd_a', title: '舞蹈甲', format: 'vmd', warnings: [] } };
const click = (el: Element, shiftKey = false) => act(async () => void fireEvent.click(el, { shiftKey }));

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
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

async function mount(search = '') {
  render(<div data-preview-layer="" />);
  mountPage(() => <MmdPage shell={SHELL} />, `/?still=1${search}`, { toasts: true });
  await screen.findByRole('region', { name: '舞蹈库' });
}

/** Stands in for the stage's preview: `at` is its report of the playhead. */
function stage() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
  const watchers = new Set<(p: PreviewPosition | null) => void>();
  vi.spyOn(bridge.avatar.preview, 'onPosition').mockImplementation((cb) => (watchers.add(cb), () => void watchers.delete(cb)));
  return {
    show: vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(() => new Promise((shown) => setTimeout(() => shown(true), 20))),
    control: vi.spyOn(bridge.avatar.preview, 'control').mockResolvedValue(),
    at: (t: number, playing: boolean, action = 'mmd_a') => act(async () => watchers.forEach((cb) => cb({ t, duration: 12.5, playing, action }))),
  };
}
const TWO = [DANCE, { ...DANCE, id: 'mmd_b', title: '舞蹈乙' }];
/** What the stage was told, but for the speed it is given after every load. */
const moves = (control: { mock: { calls: [PlayControl][] } }) => control.mock.calls.map(([c]) => c).filter((c) => c.op !== 'rate');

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
    await act(async () => listeners.forEach((l) => l({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false, rate: 1, shiftS: 0, part: null })));
    await waitFor(() => expect(hide).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '停止桌面播放' })).toBeTruthy();
  });

  it('plays by the keys saved in the settings, not while a field is typed in', async () => {
    let hear: (p: ActionProgress | null) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    const read = bridge.settings.read;
    vi.spyOn(bridge.settings, 'read').mockImplementation(async () => {
      const s = await read();
      return { ...s, saved: { ...s.saved, hk_dance_ahead: 'l', hk_dance_end: '' } };
    });
    await mount();
    await screen.findByRole('button', { name: '进一帧' });
    await act(async () => hear({ id: 'mmd_a', tS: 2, durationS: 12.5, paused: true, rate: 1, shiftS: 0, part: null }));
    const press = (key: string, code: string, more = {}, on: Element = document.body) => act(async () => void fireEvent.keyDown(on, { key, code, ...more }));
    const sent = async (...of: Parameters<typeof press>) => {
      control.mockClear();
      await press(...of);
      return control.mock.calls.map(([c]) => c);
    };
    expect(await sent('l', 'KeyL')).toEqual([{ op: 'seek', at: 7 }]);
    expect(await sent('ArrowRight', 'ArrowRight')).toEqual([]);
    expect(await sent('End', 'End')).toEqual([]);
    expect(await sent('Home', 'Home')).toEqual([{ op: 'seek', at: 0 }]);
    expect(await sent('ArrowRight', 'ArrowRight', { shiftKey: true })).toEqual([{ op: 'seek', at: 1 }]);
    expect(await sent(' ', 'Space')).toHaveLength(1);
    expect(await sent(' ', 'Space', { repeat: true })).toEqual([]);
    expect(await sent('l', 'KeyL', {}, screen.getByRole('spinbutton', { name: '音乐偏移' }))).toEqual([]);
  });

  it('steps by frame and shot, repeats a part, moves the music and changes the speed of the dance on the desktop', async () => {
    let hear: (p: ActionProgress | null) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: true, detail: { id: 'mmd_a', source: null, camera: { cuts: [3, 8] },
      lanes: { mouth: null, face: null, loudness: null }, lyrics: null } });
    const offset = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    const at = (tS: number, paused = true) => act(async () => hear({ id: 'mmd_a', tS, durationS: 12.5, paused, rate: 1, shiftS: 0, part: null }));
    await mount();
    await screen.findByRole('button', { name: '进一帧' });
    await at(4, false);
    await click(await screen.findByRole('button', { name: '进一帧' }));
    expect(control.mock.calls.slice(-2).map(([c]) => c)).toEqual([{ op: 'pause' }, { op: 'seek', at: 121 / 30 }]);
    await click(screen.getByRole('button', { name: '进一帧' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'seek', at: 122 / 30 });
    await click(screen.getByRole('button', { name: '进一帧' }), true);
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

    await click(screen.getByTitle('播放速度'));
    await act(async () => void fireEvent.keyDown(screen.getByRole('slider', { name: '播放速度' }), { key: 'ArrowLeft' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'rate', rate: 0.95 });
    expect((await bridge.dances.get()).speed).toBe(0.95);
  });

  it('puts a mark where she stands and takes it away again, names it, and dances only from and to the places picked on the bar', async () => {
    const s = stage(), set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(4, false);
    const bar = screen.getByRole('slider', { name: '播放进度' });
    fireEvent.keyDown(document.body, { key: 'm' });
    fireEvent.contextMenu(await screen.findByRole('button', { name: '0:04' }));
    await click(await screen.findByRole('menuitem', { name: '给标记起名' }));
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: '名称' }), long = 'x'.repeat(63);
    // The letters of an input method count once they are a word.
    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: `${long}fuge` }, isComposing: true });
    expect(field.value).toBe(`${long}fuge`);
    fireEvent.input(field, { target: { value: `${long}副歌` }, isComposing: true });
    fireEvent.compositionEnd(field);
    expect(field.value).toBe(`${long}副`);
    fireEvent.change(field, { target: { value: ' 副歌 ' } });
    await click(screen.getByRole('button', { name: '保存' }));
    await click(screen.getByRole('button', { name: '副歌' }));
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: 4 });
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('mmd_a', { marks: [{ t: 4, name: '副歌' }] }));

    // The bar is 360 px from x 400 on, for 12.5 s.
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, marks: [{ t: 4, name: '副歌' }] }] });
    const shows = s.show.mock.calls.length;
    for (const [x, name] of [[436, '从这里开始跳'], [688, '跳到这里为止']] as const) {
      fireEvent.contextMenu(bar, { clientX: x, clientY: 100 });
      await click(await screen.findByRole('menuitem', { name }));
    }
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('mmd_a', { trim: { from: 1.25, to: 10 } }));
    await waitFor(() => expect(s.show.mock.calls.length, 'the stage plays the new part').toBeGreaterThan(shows));
    await s.at(4, false);
    fireEvent.keyDown(document.body, { key: 'm' });
    expect(screen.queryByRole('button', { name: '副歌' })).toBeNull();
  });

  it('a mark right after a seek while she dances stands at the place gone to', async () => {
    const s = stage(), set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(4, true);
    await new Promise((r) => setTimeout(r, 300));
    fireEvent.keyDown(document.body, { key: 'Home' });
    fireEvent.keyDown(document.body, { key: 'm' });
    await waitFor(() => expect(set).toHaveBeenCalled());
    expect(set.mock.lastCall![1].marks![0]!.t).toBeLessThan(0.2);
  });

  it('takes away the nearest mark, also once the library has read it again, and puts no second one at the same place', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, marks: [{ t: 4, name: '甲' }, { t: 4.01, name: '乙' }] }] });
    const s = stage(), set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    const saved = (marks: MmdEntry['marks']) => {
      vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, marks }] });
      return waitFor(() => expect(set).toHaveBeenLastCalledWith('mmd_a', { marks }));
    };
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(4.01, false);
    fireEvent.keyDown(document.body, { key: 'm' });
    await saved([{ t: 4, name: '甲' }]);
    for (const _ of [1, 2]) {
      fireEvent.contextMenu(screen.getByRole('slider', { name: '播放进度' }), { clientX: 436, clientY: 100 });
      await click(await screen.findByRole('menuitem', { name: '在这里加标记' }));
    }
    fireEvent.contextMenu(await screen.findByRole('button', { name: '0:01' }));
    await saved([{ t: 1.25, name: '' }, { t: 4, name: '甲' }]);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    await click(await screen.findByRole('menuitem', { name: '删除标记' }));
    await saved([{ t: 4, name: '甲' }]);
  });

  it('another dance closes the menu and the name of a mark, and takes no place a seek of the one before went to', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO.map((e) => ({ ...e, marks: [{ t: 2, name: '' }] })) });
    const s = stage(), set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(1, false);
    fireEvent.contextMenu(await screen.findByRole('button', { name: '0:02' }));
    await click(await screen.findByRole('menuitem', { name: '给标记起名' }));
    expect(screen.getByRole('textbox', { name: '名称' })).toBeTruthy();
    await act(async () => shelf.props.onPreview('mmd_b'));
    expect(screen.queryByRole('textbox', { name: '名称' })).toBeNull();
    await s.at(1, false, 'mmd_b');
    fireEvent.contextMenu(screen.getByRole('slider', { name: '播放进度' }), { clientX: 436, clientY: 100 });
    expect(await screen.findByRole('menuitem', { name: '在这里加标记' })).toBeTruthy();
    await act(async () => shelf.props.onPreview('mmd_a'));
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: '在这里加标记' })).toBeNull());
    await s.at(1, false);
    fireEvent.keyDown(document.body, { key: 'End' });
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: 12.5 });
    await act(async () => shelf.props.onPreview('mmd_b'));
    await s.at(1, false, 'mmd_b');
    fireEvent.keyDown(document.body, { key: 'm' });
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('mmd_b', { marks: [{ t: 1, name: '' }, { t: 2, name: '' }] }));
  });

  it('takes where she stands for an end of the part, past its other end too, and says why it cannot while she is not in that dance', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, trim: { from: 0, to: 5 } }, TWO[1]!] });
    const s = stage(), set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    const here = () => within(screen.getByRole('group', { name: '开始于' })).getByRole('button', { name: '用现在的位置' });
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    expect(isDisabled(here())).toBe(true);
    fireEvent.focus(here());
    expect(document.body.textContent).toContain('当前未在页内预览中播放该舞蹈');
    for (const key of ['重复一段', '退一帧', '进一帧']) expect(whyOff(screen.getByRole('button', { name: key }))).toContain('当前未在页内预览中播放该舞蹈');
    await s.at(6, false);
    expect(whyOff(screen.getByRole('button', { name: '进一帧' }))).not.toContain('当前未在');
    expect(isDisabled(here())).toBe(false);
    await click(here());
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('mmd_a', { trim: { from: 6, to: 12.5 } }));
    await act(async () => shelf.props.onPreview('mmd_b'));
    await s.at(6, false, 'mmd_b');
    expect(isDisabled(here())).toBe(true);
  });

  it('a number typed in the timer is kept by a press elsewhere and not by Escape, and a play is sent after it', async () => {
    const changed = vi.spyOn(bridge.dances, 'change').mockReturnValue(new Promise(() => {}));
    const play = vi.spyOn(bridge.dances, 'play');
    await mount();
    await waitFor(() => expect(shelf.props.playOff).toBeNull());
    const type = async (text: string) => {
      await click(screen.getByRole('button', { name: '倒数和定时' }));
      const field = screen.getByRole('spinbutton', { name: '开始前倒数' });
      await act(async () => (field.focus(), void fireEvent.change(field, { target: { value: text } })));
      return field;
    };
    fireEvent.keyDown(await type('3'), { key: 'Escape' });
    expect(screen.queryByRole('spinbutton', { name: '开始前倒数' })).toBeNull();
    expect(changed).not.toHaveBeenCalled();
    await type('7');
    await act(async () => void fireEvent.pointerDown(document.body));
    expect(screen.queryByRole('spinbutton', { name: '开始前倒数' })).toBeNull();
    await waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith({ op: 'countIn', seconds: 7 }));
    await act(async () => shelf.props.onPlay({ start: 'mmd_a' }));
    expect(play, 'the shell takes them in order').toHaveBeenCalledOnce();
  });

  it('leaves another motion on the desktop alone, whose speed is not that of the dances', async () => {
    const hear = new Set<(p: ActionProgress | null) => void>();
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => (hear.add(cb), () => void hear.delete(cb)));
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    let tell: (s: DancesState) => void = () => {};
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((tell = cb), cb(EMPTY_DANCES), () => {}));
    vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await act(async () => hear.forEach((cb) => cb({ id: 'wave', tS: 1, durationS: 3, paused: false, rate: 1.5, shiftS: 0, part: null })));
    expect(screen.getByTitle('播放速度').textContent).toBe('1×');
    await act(async () => tell({ ...EMPTY_DANCES, coming: 'mmd_a', startsAt: Date.now() + 3000 }));
    await click(screen.getByTitle('播放速度'));
    await act(async () => void fireEvent.keyDown(screen.getByRole('slider', { name: '播放速度' }), { key: 'ArrowLeft' }));
    await act(async () => void fireEvent.keyDown(screen.getByRole('spinbutton', { name: '音乐偏移' }), { key: 'ArrowUp' }));
    expect((await bridge.dances.get()).speed).toBe(0.95);
    expect(control).not.toHaveBeenCalled();
  });

  it('goes on to the next dance where the part she dances ends, and starts one at its own part', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, importedAt: 2, trim: { from: 0, to: 8 } }, { ...TWO[1]!, importedAt: 1, trim: { from: 3, to: 12.5 } }] });
    const s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await s.at(7.95, true);
    await s.at(8, false);
    await waitFor(() => expect(s.show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_b' })));
    await waitFor(() => expect(s.control).toHaveBeenCalledWith({ op: 'seek', at: 3 }));
  });

  it('a pause in what she leaves out of a dance is no end of it', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, importedAt: 2, trim: { from: 0, to: 8 } }, { ...TWO[1]!, importedAt: 1 }] });
    const s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await s.at(10, true);
    await s.at(10.5, false);
    expect(shelf.props.shown).toBe('mmd_a');
    // Up to the file's end, it is one.
    await s.at(12.4, true);
    await s.at(12.499, false);
    expect(shelf.props.shown).toBe('mmd_b');
  });

  it('stands at the start of the part she dances when the page opens, and goes there once another part leaves out where she was', async () => {
    const [a] = [{ ...DANCE, trim: { from: 3, to: 12 } }];
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [a!] });
    const s = stage();
    vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(s.control).toHaveBeenCalledWith({ op: 'seek', at: 3 }));
    expect(s.control).not.toHaveBeenCalledWith({ op: 'resume' });
    const sound = () => (shelf.props.offsets(a!) as ReactElement<{ sound: DanceSound }>).props.sound;
    for (const [at, trim, back] of [[7, { from: 4, to: 12 }, 7], [11, { from: 4, to: 9 }, 4]] as const) {
      await s.at(at, true);
      s.control.mockClear();
      await act(async () => sound().set(a!, { ...sound().of(a!), trim }));
      await waitFor(() => expect(moves(s.control)).toEqual([{ op: 'seek', at: back }, { op: 'resume' }]));
      vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...a!, trim }] });
    }
  });

  it('does not load the dance again for a change that was not saved', async () => {
    const { show, at } = stage();
    vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue({ ok: false, reason: 'busy' });
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await at(3, true);
    const before = show.mock.calls.length, sound = (shelf.props.offsets(DANCE) as ReactElement<{ sound: DanceSound }>).props.sound;
    await act(async () => sound.set(DANCE, { ...sound.of(DANCE), trim: { from: 1, to: 9 } }));
    expect(await screen.findByText(/^调整没有保存/)).toBeTruthy();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(show.mock.calls.length).toBe(before);
  });

  it('zooms the bar at the pointer: a press on it then goes to the second shown there', async () => {
    const s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(6, false);
    const bar = screen.getByRole('slider', { name: '播放进度' });
    bar.setPointerCapture = vi.fn();
    const press = (x: number) => {
      fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: x });
      fireEvent.pointerUp(bar, { pointerId: 1, button: 0, clientX: x });
    };
    // Halfway along, 6.25 s, stays under the pointer; the bar shows half as much around it.
    fireEvent.wheel(bar, { deltaY: -Math.LN2 / 0.002, clientX: 580 });
    press(580);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: expect.closeTo(6.25, 3) });
    press(760);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: expect.closeTo(9.375, 3) });
    await click(screen.getByRole('button', { name: '放大进度条' }));
    press(760);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: 12.5 });
    // Away from where she stands, the bar stays where it was zoomed.
    await s.at(1, false);
    fireEvent.wheel(bar, { deltaY: -Math.LN2 / 0.002, clientX: 688 });
    press(400);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: expect.closeTo(5, 3) });
    await click(screen.getByRole('button', { name: '放大进度条' }));
    // A trackpad's steps are small.
    for (let i = 0; i < 100; i += 1) fireEvent.wheel(bar, { deltaY: -2, clientX: 400 });
    press(760);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: expect.closeTo(12.5 * Math.exp(-0.4), 3) });
  });

  it('looks at her from a side by key, past the camera the dance has, and back through it', async () => {
    const view = vi.spyOn(bridge.avatar.preview, 'view'), s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    fireEvent.keyDown(document.body, { key: '7' });
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ turn: 0, tilt: 80, free: true }));
    fireEvent.keyDown(document.body, { key: '0' });
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ turn: 0, tilt: 0 }));
    expect(view.mock.lastCall![0].free).toBeUndefined();
  });

  it('shows her whole, half or close, past the camera the dance has, and keeps the place for the dance', async () => {
    const view = vi.spyOn(bridge.avatar.preview, 'view'), setMedia = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED), change = vi.spyOn(bridge.dances, 'change'), s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    const key = (name: string) => screen.getByRole('button', { name }), pick = (name: string) => click(screen.getByRole('radio', { name }));
    // Nothing of the user's to keep: the dance moves the camera itself.
    expect(screen.getByRole('radio', { name: '自带镜头' }).getAttribute('aria-checked')).toBe('true');
    expect(isDisabled(key('存下这个机位'))).toBe(true);
    await pick('近景');
    await pick('侧面');
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ shot: 'close', turn: 90, free: true }));
    await click(key('存下这个机位'));
    await waitFor(() => expect(setMedia).toHaveBeenCalledWith('mmd_a', { useCamera: false }));
    expect(change).toHaveBeenCalledWith({ op: 'view', id: 'mmd_a', view: expect.objectContaining({ shot: 'close', turn: 90, tilt: 0, zoom: 1, pan: [0, 0], fov: 30 }) });
    expect(s.show).toHaveBeenCalledTimes(1);
  });

  it('puts the place kept earlier back when the dance does not leave its own camera', async () => {
    let tell: (s: DancesState) => void = () => {};
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((tell = cb), () => {}));
    vi.spyOn(bridge.mmd, 'setMedia').mockRejectedValue(new Error('disk_full'));
    const change = vi.spyOn(bridge.dances, 'change').mockResolvedValue(null), was = { shot: 'full', turn: 180, tilt: 0, zoom: 1, pan: [0, 0], fov: 30, aspect: 0.5625 } satisfies DanceView;
    stage();
    await mount();
    await act(async () => tell({ ...EMPTY_DANCES, views: { mmd_a: was } }));
    await click(await screen.findByRole('radio', { name: '近景' }));
    await click(screen.getByRole('button', { name: '存下这个机位' }));
    await waitFor(() => expect(change.mock.calls.map(([c]) => c)).toEqual([{ op: 'view', id: 'mmd_a', view: expect.objectContaining({ shot: 'close' }) }, { op: 'view', id: 'mmd_a', view: was }]));
  });

  it('keeps no place before the one kept earlier, which 撤销 puts back, is read', async () => {
    let tell: (s: DancesState) => void = () => {};
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((tell = cb), () => {}));
    stage();
    await mount();
    await click(await screen.findByRole('radio', { name: '近景' }));
    const save = () => isDisabled(screen.getByRole('button', { name: '存下这个机位' }));
    expect(save()).toBe(true);
    await act(async () => tell(EMPTY_DANCES));
    expect(save()).toBe(false);
  });

  it('starts a dance from the place kept for it, goes back there, and forgets it', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, useCamera: false }] });
    const kept = { shot: 'half' as const, fov: 24, turn: 180, tilt: 10, zoom: 1.5, pan: [0.1, 0] as [number, number], aspect: 1.2 };
    await bridge.dances.change({ op: 'view', id: 'mmd_a', view: kept });
    const view = vi.spyOn(bridge.avatar.preview, 'view'), s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject(kept));
    expect(screen.queryByRole('button', { name: '镜头回正' })).toBeNull();
    await click(screen.getByRole('radio', { name: '全身' }));
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ shot: 'full', turn: 180, zoom: 1, pan: [0, 0] }));
    await click(screen.getByRole('button', { name: '镜头回正' }));
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject(kept));
    await click(screen.getByRole('radio', { name: '镜头' }));
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(view.mock.lastCall![0]).toMatchObject({ shot: 'full', turn: 0, tilt: 0, zoom: 1, fov: 30 }));
    expect((await bridge.dances.get()).views).toEqual({});
  });

  it('gives the desktop a view picked while the dance is being made once she dances, and drops one the stage was only turned to', async () => {
    let hear: (p: ActionProgress | null) => void = () => {}, tell: (s: DancesState) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((tell = cb), cb(EMPTY_DANCES), () => {}));
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    const make = (id: string) => act(async () => (hear(null), tell({ ...EMPTY_DANCES, coming: id, startsAt: Date.now() + 3000 })));
    const start = (id: string) => act(async () => (tell({ ...EMPTY_DANCES, now: id }), hear({ id, tS: 0, durationS: 12.5, paused: false, rate: 1, shiftS: 0, part: null })));
    stage();
    await mount();
    await click(await screen.findByRole('radio', { name: '近景' }));
    await make('mmd_a');
    expect(screen.getByRole('radio', { name: '自带镜头' }).getAttribute('aria-checked')).toBe('true');
    await click(screen.getByRole('radio', { name: '半身' }));
    expect(control).not.toHaveBeenCalled();
    await start('mmd_a');
    await waitFor(() => expect(control.mock.calls).toEqual([[{ op: 'view', view: expect.objectContaining({ shot: 'half' }) }]]));

    // Skipped before she danced it, the dance takes no view of then the next time.
    control.mockClear();
    await make('mmd_a');
    await click(screen.getByRole('radio', { name: '全身' }));
    await make('mmd_b');
    await start('mmd_b');
    await make('mmd_a');
    await start('mmd_a');
    expect(control).not.toHaveBeenCalled();
  });

  it('gives a stage that opens after the saved speed was read that speed', async () => {
    await bridge.dances.change({ op: 'speed', speed: 1.5 });
    const s = stage();
    const open = deferred<boolean>();
    s.show.mockReturnValue(open.promise);
    await mount();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    s.control.mockClear();
    await act(async () => open.resolve(true));
    await waitFor(() => expect(s.control).toHaveBeenCalledWith({ op: 'rate', rate: 1.5 }));
  });

  it('turns the camera of the dance on the desktop by the same keys', async () => {
    let hear: (p: ActionProgress | null) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    stage();
    await mount();
    await act(async () => hear({ id: 'mmd_a', tS: 3, durationS: 12.5, paused: false, rate: 1, shiftS: 0, part: null }));
    await click(await screen.findByRole('radio', { name: '半身' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'view', view: expect.objectContaining({ shot: 'half' }) });
    await click(screen.getByRole('radio', { name: '自带镜头' }));
    expect(control).toHaveBeenLastCalledWith({ op: 'camera', on: true });
  });

  it('shows a dragged light at once, and saves it for every dance or only for this one', async () => {
    const look = vi.spyOn(bridge.avatar.preview, 'look').mockResolvedValue(), save = vi.spyOn(bridge.settings, 'save'), s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await click(screen.getByRole('radio', { name: '画面' }));
    const light = () => screen.getByRole('slider', { name: '主光源强度' });
    const drag = async (to: number) => {
      fireEvent.pointerDown(light());
      fireEvent.change(light(), { target: { value: String(to) } });
      await waitFor(() => expect(look.mock.lastCall![0]).toEqual({ 'rnd.lightStrength': to / 100 }));
      fireEvent.pointerUp(window);
    };
    await drag(140);
    expect(save).not.toHaveBeenCalled();
    await waitFor(() => expect(save).toHaveBeenCalledWith({ 'rnd.lightStrength': 1.4 }));
    // What was tried goes once it is saved, so that the stage shows what the settings say.
    await waitFor(() => expect(look.mock.lastCall![0]).toBeNull());
    await click(screen.getByRole('switch', { name: '只给这支舞' }));
    await waitFor(async () => expect((await bridge.dances.get()).looks.mmd_a).toMatchObject({ 'rnd.lightStrength': 1.4, 'rnd.glow': expect.anything() }));
    await drag(80);
    await waitFor(async () => expect((await bridge.dances.get()).looks.mmd_a).toMatchObject({ 'rnd.lightStrength': 0.8 }));
    expect(save).toHaveBeenCalledTimes(1);
    await click(screen.getByRole('switch', { name: '只给这支舞' }));
    await waitFor(async () => expect((await bridge.dances.get()).looks).toEqual({}));
    expect((light() as HTMLInputElement).value).toBe('140');
  });

  /** The page's 画面 panel, and a drag of its light strength that has not come to rest yet. */
  async function lookPanel() {
    const look = vi.spyOn(bridge.avatar.preview, 'look').mockResolvedValue(), save = vi.spyOn(bridge.settings, 'save'), s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await click(screen.getByRole('radio', { name: '画面' }));
    const light = () => screen.getByRole<HTMLInputElement>('slider', { name: '主光源强度' });
    return {
      look, save, light,
      drag: (to: number) => {
        fireEvent.pointerDown(light());
        fireEvent.change(light(), { target: { value: String(to) } });
        fireEvent.pointerUp(window);
      },
      only: () => click(screen.getByRole('switch', { name: '只给这支舞' })),
      own: async () => (await bridge.dances.get()).looks.mmd_a,
    };
  }
  const settle = () => act(() => new Promise((r) => setTimeout(r, 400)));

  it('a slider that has not come to rest saves to what it was dragged in, before the panel goes over to the other or is reset', async () => {
    const p = await lookPanel();
    p.drag(140);
    await p.only();
    await settle();
    expect(p.save.mock.calls).toEqual([[{ 'rnd.lightStrength': 1.4 }]]);
    expect(await p.own()).toMatchObject({ 'rnd.lightStrength': 1.4 });
    p.drag(80);
    await p.only();
    await settle();
    expect(await p.own()).toBeUndefined();
    expect(p.save).toHaveBeenCalledTimes(1);
    expect(p.light().value).toBe('140');
    await click(screen.getByRole('button', { name: '撤销' }));
    await settle();
    expect(await p.own()).toMatchObject({ 'rnd.lightStrength': 0.8 });
    p.drag(120);
    await click(screen.getByRole('button', { name: '恢复默认' }));
    await settle();
    expect(await p.own()).toMatchObject({ 'rnd.lightStrength': 1 });
    expect(p.light().value).toBe('100');
  });

  it('a ball let go elsewhere, back where it was or cancelled leaves nothing of the drag on the stage', async () => {
    const p = await lookPanel(), ball = screen.getByRole('slider', { name: '主光方向' });
    const was = ball.getAttribute('aria-valuetext'), at = { clientX: 700, clientY: 400, pointerId: 1, button: 0 };
    const tries = async () => {
      fireEvent.pointerDown(ball, at);
      await waitFor(() => expect(p.look.mock.lastCall![0]).not.toBeNull());
    };
    await tries();
    fireEvent.pointerCancel(ball, at);
    await waitFor(() => expect(p.look.mock.lastCall![0]).toBeNull());
    expect([p.save.mock.calls, ball.getAttribute('aria-valuetext')]).toEqual([[], was]);
    await tries();
    fireEvent.pointerUp(ball, { ...at, clientX: 420 });
    await waitFor(() => expect(p.save).toHaveBeenCalledTimes(1));
    await settle();
    expect(p.look.mock.lastCall![0]).toBeNull();
  });

  it('a save of the dance before that ends late leaves what the next one tries', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: TWO });
    const p = await lookPanel(), saved = deferred<Awaited<ReturnType<typeof bridge.settings.save>>>();
    p.save.mockReturnValueOnce(saved.promise);
    p.drag(140);
    await act(async () => shelf.props.onPreview('mmd_b'));
    await waitFor(() => expect(p.save).toHaveBeenCalledTimes(1));
    fireEvent.pointerDown(p.light());
    fireEvent.change(p.light(), { target: { value: '60' } });
    await waitFor(() => expect(p.look.mock.lastCall![0]).toEqual({ 'rnd.lightStrength': 0.6 }));
    await act(async () => saved.resolve({ restart: 'none', values: {}, notApplied: [] }));
    await settle();
    expect(p.look.mock.lastCall![0]).toEqual({ 'rnd.lightStrength': 0.6 });
    fireEvent.pointerUp(window);
  });

  it('a lens that has not come to rest goes to the desktop only while the stage is still seen at it', async () => {
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: TWO.map((e) => ({ ...e, hasCamera: false })) });
    let hear: (p: ActionProgress | null) => void = () => {};
    vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => {
      const before = hear;
      hear = (p) => (before(p), cb(p));
      return () => {};
    });
    const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
    stage();
    await mount();
    const dances = (id: string) => act(async () => hear({ id, tS: 3, durationS: 12.5, paused: false, rate: 1, shiftS: 0, part: null }));
    await dances('mmd_a');
    await click(screen.getByRole('radio', { name: '镜头' }));
    const lens = () => screen.getByRole<HTMLInputElement>('slider', { name: '视野' });
    const drag = (to: number) => {
      fireEvent.pointerDown(lens());
      fireEvent.change(lens(), { target: { value: String(to) } });
      fireEvent.pointerUp(window);
    };
    drag(45);
    await settle();
    expect(control.mock.calls).toEqual([[{ op: 'view', view: expect.objectContaining({ fov: 45 }) }]]);
    drag(50);
    await dances('mmd_b');
    await settle();
    expect(control).toHaveBeenCalledTimes(1);
    expect(lens().value).toBe('30');
  });

  it('a dance counted in for the desktop can be stopped, and one her renderer did not take says why', async () => {
    let tell: (s: DancesState) => void = () => {};
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((tell = cb), cb({ ...EMPTY_DANCES, refused: { id: 'mmd_a', reason: 'missing' } }), () => {}));
    const stop = vi.spyOn(bridge.dances, 'stop').mockResolvedValue(undefined as never);
    await mount();
    // One of before the page opened is no news.
    expect(screen.queryByText(PLAY_REFUSED.missing!)).toBeNull();
    await act(async () => tell({ ...EMPTY_DANCES, coming: 'mmd_a', startsAt: Date.now() + 3000 }));
    await click(screen.getByRole('button', { name: '停止桌面播放' }));
    expect(stop).toHaveBeenCalled();
    await act(async () => tell({ ...EMPTY_DANCES, refused: { id: 'mmd_a', reason: 'no_room' } }));
    expect(await screen.findByText(PLAY_REFUSED.no_room!)).toBeTruthy();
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
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', { bgm: { offsetS: 0.05 }, vocal: { volume: 0.95 } }));
    expect(set).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(moves(control)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]));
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
    // The lit part of the bar.
    expect(Number(screen.getByRole('slider', { name: '播放进度' }).style.getPropertyValue('--f'))).toBeCloseTo(7 / 12.5, 1);
    control.mockClear();
    const read = deferred<Awaited<ReturnType<typeof bridge.mmd.list>>>();
    list.mockReturnValue(read.promise);
    const volume = () => screen.getByRole<HTMLInputElement>('spinbutton', { name: '人声音量' });
    await click(screen.getByRole('button', { name: '更换配套文件' }));
    const dialog = within(screen.getByRole('dialog', { name: '更换配套文件' }));
    fireEvent.keyDown(dialog.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' });
    await click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(moves(control)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]));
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
    vi.spyOn(bridge.mmd, 'detail').mockResolvedValue({ ok: true, detail: { id: 'mmd_a', source: null, camera: null, lanes: { mouth: null, face: null, loudness: null },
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
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', { lyrics: { offsetS: 0.05, shown: false } }));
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
    expect(moves(control)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]);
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
    await waitFor(() => expect(set.mock.calls.map(([, m]) => m.vocal)).toEqual([{ volume: 0.5 }, { offsetS: 2, volume: 0.5 }]));
  });

  it('plays the dance shown on the desktop: from its place in the queue, else with the library as the queue; and stops it', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [...TWO, { ...DANCE, id: 'mmd_c', failed: { si: 'missing_bones' } }] });
    const play = vi.spyOn(bridge.dances, 'play');
    await mount('&sel=mmd_b');
    const key = await screen.findByRole('button', { name: '桌面播放' });
    await waitFor(() => expect(isDisabled(key)).toBe(false));
    await click(key);
    expect(play).toHaveBeenLastCalledWith({ ids: ['mmd_a', 'mmd_b'], from: 'all', start: 'mmd_b' });
    expect(shelf.props).toMatchObject({ desk: true, shown: 'mmd_b' });
    // The page goes with the desktop.
    await click(screen.getByRole('button', { name: '下一支' }));
    expect(shelf.props.shown).toBe('mmd_a');
    await click(screen.getByRole('button', { name: '停止桌面播放' }));
    expect((await bridge.dances.get()).now).toBeNull();
    expect(shelf.props).toMatchObject({ desk: false, shown: 'mmd_a' });
    await click(screen.getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenLastCalledWith({ start: 'mmd_a' });
    await click(screen.getByRole('button', { name: '停止桌面播放' }));
    // A list open with it goes before both.
    shelf.playOf.mockReturnValueOnce({ ids: ['mmd_a'], from: 'favorites', start: 'mmd_a' });
    await click(screen.getByRole('button', { name: '桌面播放' }));
    expect(play).toHaveBeenLastCalledWith({ ids: ['mmd_a'], from: 'favorites', start: 'mmd_a' });
  });

  it.each([
    ['nothing she can play', () => Promise.resolve({ ok: false as const, reason: 'empty' as const }), /^没有可以播放的舞蹈/],
    ['no answer from her', () => Promise.resolve({ ok: false as const, reason: 'not_started' as const }), /^播放失败/],
    ['舞蹈 switched off', () => Promise.reject({ code: 'plugin_off' }), /已关闭.*舞蹈/],
  ])('says why the desktop did not play: %s', async (_, answer, said) => {
    vi.spyOn(bridge.dances, 'play').mockImplementation(answer);
    await mount();
    await waitFor(() => expect(shelf.props.playOff).toBeNull());
    await act(async () => shelf.props.onPlay({ start: 'mmd_a' }));
    expect(await screen.findByText(said)).toBeTruthy();
  });

  it('plays a row picked on the stage and goes on by the play mode once it ends', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [...TWO, { ...DANCE, id: 'mmd_c', title: '舞蹈丙' }] });
    await bridge.dances.change({ op: 'add', to: 'queue', ids: ['mmd_c', 'mmd_b'] });
    const { show, control, at } = stage();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    control.mockClear();
    await act(async () => shelf.props.onPreview('mmd_c'));
    await waitFor(() => expect(control.mock.calls.map(([c]) => c)).toContainEqual({ op: 'resume' }));
    const end = async (id: string) => {
      await at(12, true, id);
      await at(12.49, false, id);
    };
    await end('mmd_c');
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_b' })));
    // Paused, it stays; and so it does at the queue's end when that does not repeat.
    await at(5, true, 'mmd_b');
    await at(5, false, 'mmd_b');
    expect(shelf.props.shown).toBe('mmd_b');
    await act(async () => void (await bridge.dances.change({ op: 'loop', loop: 'off' })));
    await end('mmd_b');
    expect(shelf.props.shown).toBe('mmd_b');
    await act(async () => void (await bridge.dances.change({ op: 'loop', loop: 'all' })));
    await end('mmd_b');
    expect(shelf.props.shown).toBe('mmd_c');
  });

  it('上一支 in shuffle does not go back to a dance that left the queue', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [...TWO, { ...DANCE, id: 'mmd_c', title: '舞蹈丙' }] });
    await bridge.dances.change({ op: 'add', to: 'queue', ids: ['mmd_a', 'mmd_b'] });
    await bridge.dances.change({ op: 'loop', loop: 'shuffle' });
    await mount('&sel=mmd_a');
    await click(await screen.findByRole('button', { name: '下一支' }));
    expect(shelf.props.shown).toBe('mmd_b');
    await act(async () => {
      await bridge.dances.change({ op: 'remove', from: 'queue', ids: ['mmd_a'] });
      await bridge.dances.change({ op: 'add', to: 'queue', ids: ['mmd_c'] });
    });
    await click(screen.getByRole('button', { name: '上一支' }));
    expect(shelf.props.shown).toBe('mmd_c');
  });

  it('plays a dance picked while the one before it is still loading, or has just shown', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    const { show, control } = stage();
    const loads: (() => void)[] = [];
    show.mockImplementation(() => new Promise((shown) => void loads.push(() => shown(true))));
    await mount();
    const wanted = (id: string) => waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: id })));
    await wanted('mmd_a');
    const old = loads.at(-1)!;
    // The old load ends before the page has asked for the picked one.
    await act(async () => shelf.props.onPreview('mmd_b'));
    control.mockClear();
    await act(async () => old());
    expect(control).not.toHaveBeenCalled();
    await wanted('mmd_b');
    // The pick comes between the load's paint and the page's effects on it.
    const el = document.querySelector('[data-preview-stage]')!;
    const picked = new Promise<void>((done) => {
      const seen = new MutationObserver(() => {
        if (!el.hasAttribute('data-live')) return;
        seen.disconnect();
        shelf.props.onPreview('mmd_a');
        done();
      });
      seen.observe(el, { attributes: true });
    });
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    loads.at(-1)!();
    await picked;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    await wanted('mmd_a');
    control.mockClear();
    await act(async () => loads.at(-1)!());
    await waitFor(() => expect(control.mock.calls.map(([c]) => c)).toContainEqual({ op: 'resume' }));
  });

  it('loads the dance on the stage again where it was once its feet are set otherwise, and not for its camera', async () => {
    const { show, control, at } = stage();
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await at(7, true);
    const before = show.mock.calls.length;
    control.mockClear();
    await act(async () => shelf.props.onOption('mmd_a', { useCamera: false }));
    expect(set).toHaveBeenCalledWith('mmd_a', { useCamera: false });
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect([show.mock.calls.length, moves(control)]).toEqual([before, []]);
    const read = deferred<Awaited<ReturnType<typeof bridge.mmd.list>>>();
    vi.mocked(bridge.mmd.list).mockReturnValue(read.promise);
    await act(async () => void shelf.props.onOption('mmd_a', { footIk: 'off' }));
    await waitFor(() => expect(show.mock.calls.length).toBeGreaterThan(before));
    // The switches show what the list has, so none is pressed before it has the change.
    expect(shelf.props.editOff).not.toBeNull();
    await act(async () => read.resolve({ ok: true, entries: [{ ...DANCE, footIk: 'off' }] }));
    await waitFor(() => expect(shelf.props.editOff).toBeNull());
    await waitFor(() => expect(moves(control)).toEqual([{ op: 'seek', at: 7 }, { op: 'resume' }]));
  });

  it('leaves the dance on the stage alone while the files of another one are changed', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, vocal: { name: 'v.wav', offsetS: 0, volume: 1 } }, TWO[1]!] });
    const { show, at } = stage();
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount('&sel=mmd_b');
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_b' })));
    await at(3, true, 'mmd_b');
    const before = show.mock.calls.length;
    await click(await screen.findByRole('button', { name: '更换配套文件' }));
    const dialog = within(await screen.findByRole('dialog', { name: '更换配套文件' }));
    fireEvent.keyDown(dialog.getByRole('spinbutton', { name: '人声音量' }), { key: 'ArrowDown' });
    await click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', expect.anything()));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(show.mock.calls.length).toBe(before);
  });

  it('does not load the dance again for a change of its lyrics alone', async () => {
    const sung = { ...DANCE, vocal: { name: 'v.wav', offsetS: 0, volume: 1 }, lyrics: { name: 'a.lrc', offsetS: 0, shown: true } };
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [sung] });
    const { show, at } = stage();
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await at(3, true);
    const before = show.mock.calls.length;
    await click(await screen.findByRole('switch', { name: '显示歌词' }));
    await waitFor(() => expect(set).toHaveBeenCalled());
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(show.mock.calls.length).toBe(before);
  });

  it('停止 also calls off a play that waits for a change being saved', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    const play = vi.spyOn(bridge.dances, 'play');
    await mount();
    await waitFor(() => expect(shelf.props.playOff).toBeNull());
    await act(async () => shelf.props.onPlay({ start: 'mmd_a', ids: ['mmd_a', 'mmd_b'], from: 'all' }));
    await waitFor(() => expect(shelf.props.desk).toBe(true));
    const saving = deferred<typeof SAVED>();
    vi.spyOn(bridge.mmd, 'setMedia').mockReturnValue(saving.promise);
    const [a] = TWO as [MmdEntry], sound = (shelf.props.offsets(a) as ReactElement<{ sound: DanceSound }>).props.sound;
    await act(async () => sound.set(a, { ...sound.of(a), bgm: { offsetS: 1 } }));
    await act(async () => shelf.props.onPlay({ start: 'mmd_b' }));
    await click(screen.getByRole('button', { name: '停止桌面播放' }));
    await act(async () => saving.resolve(SAVED));
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('moves the music of the dance whose offsets are open, not of another that plays', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    const { control } = stage();
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockResolvedValue(SAVED);
    await mount('&sel=mmd_b');
    const field = await screen.findByRole('spinbutton', { name: '音乐偏移' });
    await waitFor(() => expect(isDisabled(field)).toBe(false));
    control.mockClear();
    await act(async () => void fireEvent.keyDown(field, { key: 'ArrowUp' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith('mmd_a', { bgm: { offsetS: 0.05 } }));
    expect(moves(control)).toEqual([]);
  });

  it('删除 names the dances every character loses, deletes them only once confirmed, and one 撤销 brings them all back', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    const remove = vi.spyOn(bridge.mmd, 'remove').mockResolvedValue({ ok: true }), restore = vi.spyOn(bridge.mmd, 'restore').mockResolvedValue({ ok: true });
    await mount();
    await waitFor(() => expect(shelf.props.entries).toHaveLength(2));
    await act(async () => shelf.props.onRemove(TWO));
    const dialog = screen.getByRole('dialog', { name: '删除 2 支舞蹈' });
    expect(dialog.textContent).toMatch(/舞蹈甲舞蹈乙.*所有角色/);
    expect(remove).not.toHaveBeenCalled();
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(remove.mock.calls).toEqual([['mmd_a'], ['mmd_b']]);
    await click(await screen.findByRole('button', { name: '撤销' }));
    expect(restore.mock.calls).toEqual([['mmd_a'], ['mmd_b']]);
    // The list's own ⌘Z has the same way back, which is gone once used.
    await act(async () => shelf.changed.mock.lastCall![0]());
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it('删除 and 撤销 of several dances go on past the one that fails, which 撤销 tries again', async () => {
    const all = [...TWO, { ...DANCE, id: 'mmd_c', title: '舞蹈丙' }, { ...DANCE, id: 'mmd_d', title: '舞蹈丁' }];
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: all });
    const remove = vi.spyOn(bridge.mmd, 'remove').mockResolvedValueOnce({ ok: false, reason: 'busy' }).mockResolvedValue({ ok: true });
    const restore = vi.spyOn(bridge.mmd, 'restore').mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, reason: 'busy' }).mockResolvedValue({ ok: true });
    await mount();
    await waitFor(() => expect(shelf.props.entries).toHaveLength(4));
    await act(async () => shelf.props.onRemove(all));
    await click(within(screen.getByRole('dialog', { name: '删除 4 支舞蹈' })).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledTimes(4);
    const back = shelf.changed.mock.lastCall![0];
    await act(async () => back());
    await act(async () => back());
    expect(restore.mock.calls).toEqual([['mmd_b'], ['mmd_c'], ['mmd_d'], ['mmd_c']]);
  });

  it('a dance that cannot be made for her is not played, and the key says why', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [{ ...DANCE, failed: { si: 'missing_bones' } }] });
    const detail = vi.spyOn(bridge.mmd, 'detail');
    await mount();
    const key = await screen.findByRole('button', { name: '桌面播放' });
    expect(isDisabled(key)).toBe(true);
    fireEvent.focus(key);
    expect(document.body.textContent).toContain('「舞蹈甲」无法播放');
    expect(detail).not.toHaveBeenCalled();
  });

  it('says when the preview is preparing a dance and when Dance was switched off', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 80, 360, 640));
    const making = deferred<boolean>();
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockImplementation(async (r) => r.stage ? making.promise : true);
    let tell!: Parameters<typeof bridge.mmd.onBake>[0];
    vi.spyOn(bridge.mmd, 'onBake').mockImplementation((cb) => ((tell = cb), () => {}));
    await mount();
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
      await screen.findByRole('button', { name: '舞蹈甲' });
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

  it('goes on from no dance that ends under a newer pick, and plays on the page nothing the desktop took over', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: [...TWO, { ...DANCE, id: 'mmd_c', title: '舞蹈丙' }] });
    const { show, control, at } = stage();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await at(12, true);
    await act(async () => shelf.props.onPreview('mmd_b'));
    await at(12.49, false);
    expect(shelf.props.shown).toBe('mmd_b');
    // A double click: the preview its first press asked for has not shown yet.
    await act(async () => shelf.props.onPreview('mmd_c'));
    await act(async () => shelf.props.onPlay({ ids: ['mmd_c'], from: 'all', start: 'mmd_c' }));
    await waitFor(() => expect(shelf.props.desk).toBe(true));
    control.mockClear();
    await click(screen.getByRole('button', { name: '停止桌面播放' }));
    await waitFor(() => expect(shelf.props.desk).toBe(false));
    await act(() => new Promise((done) => setTimeout(done, 60)));
    expect(control.mock.calls.map(([c]) => c.op)).not.toContain('resume');
  });

  it('the keys of the player leave a menu and a dialog alone', async () => {
    const { show, control, at } = stage();
    await mount();
    await waitFor(() => expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'mmd_a' })));
    await at(5, true);
    fireEvent.keyDown(screen.getByRole('button', { name: '播放方式' }), { code: 'Period', key: '.' });
    await waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ op: 'seek' })));
    await click(screen.getByRole('button', { name: '播放方式' }));
    control.mockClear();
    const item = (await screen.findAllByRole('menuitemradio'))[0]!;
    for (const code of ['Period', 'ArrowRight']) fireEvent.keyDown(item, { code, key: code === 'Period' ? '.' : code });
    expect(moves(control)).toEqual([]);
  });

  it('stops the desktop before the dance on it leaves the library', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    vi.spyOn(bridge.mmd, 'remove').mockResolvedValue({ ok: true });
    await mount();
    await waitFor(() => expect(shelf.props.playOff).toBeNull());
    await act(async () => shelf.props.onPlay({ ids: ['mmd_a', 'mmd_b'], from: 'all', start: 'mmd_a' }));
    await waitFor(() => expect(shelf.props.desk).toBe(true));
    await act(async () => shelf.props.onRemove([DANCE]));
    await click(within(screen.getByRole('dialog', { name: '删除 1 支舞蹈' })).getByRole('button', { name: '删除' }));
    expect((await bridge.dances.get()).now).toBeNull();
  });

  it('keeps what one dance was just given while another is changed, and saves no more than that', async () => {
    const lyrics = { name: 'a.lrc', offsetS: 0, shown: true };
    const all = TWO.map((e) => ({ ...e, lyrics }));
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: all });
    const saving = deferred<typeof SAVED>();
    const set = vi.spyOn(bridge.mmd, 'setMedia').mockReturnValueOnce(saving.promise).mockResolvedValue(SAVED);
    await mount();
    await waitFor(() => expect(shelf.props.entries).toHaveLength(2));
    const offsets = (e: MmdEntry) => (shelf.props.offsets(e) as ReactElement<{ sound: DanceSound }>).props.sound;
    const [a, b] = all as [MmdEntry, MmdEntry];
    await act(async () => offsets(a).set(a, { ...offsets(a).of(a), bgm: { offsetS: 0.05 } }));
    await act(async () => offsets(b).set(b, { ...offsets(b).of(b), bgm: { offsetS: 1 } }));
    expect(offsets(a).of(a).bgm).toEqual({ offsetS: 0.05 });
    await act(async () => offsets(a).set(a, { ...offsets(a).of(a), lyrics: { offsetS: 0, shown: false } }));
    // Another window moved its lyrics meanwhile.
    expect(offsets(a).of({ ...a, lyrics: { ...lyrics, offsetS: 3 } })).toMatchObject({ bgm: { offsetS: 0.05 }, lyrics: { offsetS: 3, shown: false } });
    await act(async () => saving.resolve(SAVED));
    await waitFor(() => expect(set.mock.calls.filter(([id]) => id === 'mmd_a').map(([, m]) => m)).toEqual([{ bgm: { offsetS: 0.05 } }, { lyrics: { shown: false } }]));
  });

  it('the name on the player asks the list for its row', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({ ok: true, entries: TWO });
    await mount('&sel=mmd_b');
    // Also when another panel stands in the list's place.
    await click(screen.getByRole('radio', { name: '镜头' }));
    await click(await screen.findByRole('button', { name: '舞蹈乙' }));
    expect(shelf.find).toHaveBeenCalledOnce();
    expect(screen.getByRole('radio', { name: '列表' }).getAttribute('aria-checked')).toBe('true');
  });

  it('with 舞蹈 off reads no dance and scans no dropped file', async () => {
    setPlugins({ [pluginKey('dance')]: false });
    const scan = vi.spyOn(bridge.mmd, 'scan');
    await mount('&drop=tok');
    await screen.findByRole('button', { name: '前往开启' });
    expect(bridge.mmd.list).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
  });

  it('zooms a short dance by button down to the minimum span and disables zoom when too short', async () => {
    vi.mocked(bridge.mmd.list).mockResolvedValue({
      ok: true,
      entries: [
        { ...DANCE, id: 'mmd_short', title: '短舞', durationS: 5 },
        { ...DANCE, id: 'mmd_tiny', title: '极短舞', durationS: 1.5 },
      ],
    });
    const s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    const zoom = () => screen.getByRole('button', { name: '放大进度条' });
    expect(isDisabled(zoom())).toBe(false);
    await click(zoom());
    expect(zoom().getAttribute('aria-pressed')).toBe('true');
    await act(async () => shelf.props.onPreview('mmd_tiny'));
    expect(isDisabled(zoom())).toBe(true);
  });

  it('pans a zoomed bar back to the playhead when seeking to the same paused timestamp', async () => {
    const s = stage();
    await mount();
    await waitFor(() => expect(s.show).toHaveBeenCalled());
    await s.at(0, false);
    const bar = screen.getByRole('slider', { name: '播放进度' });
    bar.setPointerCapture = vi.fn();
    const press = (x: number) => {
      fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: x });
      fireEvent.pointerUp(bar, { pointerId: 1, button: 0, clientX: x });
    };
    // Zoom in and scroll away from 0:00 while paused at 0:00.
    await click(screen.getByRole('button', { name: '放大进度条' }));
    fireEvent.wheel(bar, { deltaX: 360, deltaY: 0, clientX: 580 });
    // Seeking to 0:00 (where t already is) must pan the zoomed view back to 0:00.
    fireEvent.keyDown(document.body, { key: 'Home', code: 'Home' });
    press(400);
    expect(s.control).toHaveBeenLastCalledWith({ op: 'seek', at: expect.closeTo(0, 3) });
  });
});
