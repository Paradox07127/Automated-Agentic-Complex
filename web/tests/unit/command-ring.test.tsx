import { QueryClientProvider } from '@tanstack/react-query';
import { act as flush, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AvatarAction, CharacterSwitchResult, MmdEntry } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, DesktopState } from '../../src/bridge/protocol';
import type { RuntimeSnapshot } from '../../src/bridge/runtimeSnapshot';
import { createQueryClient } from '../../src/data/queryClient';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { CmdRoot } from '../../src/surfaces/desktop/CmdRoot';
import { EMPTY_DANCES, type DancesState } from '../../../protocol/ui-bridge/dances.mts';
import { GIFT_IDS, type Gift, WHEEL_BOX } from '../../../protocol/ui-bridge/desktop.mts';
import { isDisabled } from './dom';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.kit;
  delete window.agenticComplex;
  window.location.hash = '';
  localStorage.clear();
});

const STATE: DesktopState = {
  freeRoam: false, quiet: false, quietUntil: null, dock: { open: false, side: 'right', compact: false },
  hidden: false, gpuLoad: null, tts: 'ready', character: { id: 'voice_a', name: '示例甲' }, characters: [], hotkeys: {},
  pips: { voice: 'on' },
  plugins: ['light_ai', 'dance'],
};

function mount(page: 'cmd' | 'bubble', state = STATE) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let push: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), cb(state), () => {}));
  const listeners = new Set<(c: DesktopCommand) => void>();
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => (listeners.add(cb), () => listeners.delete(cb)));
  window.location.hash = `#/${page}?still=1`;
  render(<QueryClientProvider client={createQueryClient()}>{page === 'cmd' ? <CmdRoot /> : <BubbleRoot />}</QueryClientProvider>);
  const command = (...cs: DesktopCommand[]) => flush(async () => cs.forEach((c) => listeners.forEach((cb) => cb(c))));
  return { bridge, command, push: (s: DesktopState) => flush(async () => push(s)) };
}

describe('her wheel', () => {
  async function wheelOn(state: Partial<DesktopState> = {}) {
    const page = mount('cmd', { ...STATE, ...state });
    let id = 0;
    const open = () => page.command({ kind: 'open', mode: 'ring', id: ++id, at: { x: 200, y: 200 } });
    await open();
    const wheel = () => screen.getByRole('menu', { name: '角色的轮盘' });
    const press = async (...keys: string[]) => {
      for (const key of keys) await flush(async () => fireEvent.keyDown(wheel(), { key }));
    };
    return { ...page, open, wheel, press, action: vi.spyOn(page.bridge.desktop, 'action'), request: vi.spyOn(page.bridge.agentd, 'request'), notice: vi.spyOn(page.bridge.desktop, 'notice'),
      close: vi.spyOn(page.bridge.window, 'close') };
  }
  const labels = () => screen.getAllByRole('menuitem').map((s) => s.getAttribute('aria-label'));
  const marked = () => screen.getAllByRole('menuitem').filter((s) => s.dataset.on).map((s) => s.getAttribute('aria-label'));
  const writes = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter(([method]) => method !== 'GET').map(([, path, body]) => [path, body]);
  const dance = (id: string, title = id): MmdEntry => ({ id, title, durationS: 252, bgm: { name: 'a.wav', offsetS: null }, vocal: null, stage: null, lyrics: null, hasCamera: true, useCamera: true, ikOff: false, footIk: 'file' as const, trim: null, faceWeight: 1, marks: [], importedAt: 0, hasFace: true, project: null, role: null, failed: {} });

  const shelf = (queue: string[], resume: string | null = null) => ({ ...EMPTY_DANCES, queue, resume });

  it('a greyed slot says why and runs nothing; a number runs its slot and closes the wheel', async () => {
    const { action, close, press, wheel } = await wheelOn({ capture: false });
    await press('5', '4');
    expect(wheel().textContent).toContain('当前画面暂不支持截图');
    expect(action).not.toHaveBeenCalled();
    await press('Escape', '4');
    expect(action.mock.calls).toEqual([['hide']]);
    await waitFor(() => expect(close.mock.calls).toEqual([[1]]));
  });

  it('展示方式 lists 全身, 半身 and 立体窗口, marks the one she has, and takes her straight to any of them', async () => {
    const { action, notice, open, press, push, wheel } = await wheelOn({ framing: 'full' });
    expect(wheel().textContent).toContain('当前为全身');
    await press('3');
    expect(labels()).toEqual(['1 全身', '2 半身', '3 立体窗口']);
    expect(marked()).toEqual(['1 全身']);
    await press('3');
    expect(notice).toHaveBeenLastCalledWith('已切换为立体窗口', true);

    await open();
    await push({ ...STATE, framing: 'window' });
    expect(wheel().textContent).toContain('当前为立体窗口');
    await press('3');
    expect(marked()).toEqual(['3 立体窗口']);
    await press('2');
    expect(notice).toHaveBeenLastCalledWith('已切换为半身', true);
    expect(action.mock.calls).toEqual([['framing', 'window'], ['framing', 'bust']]);
  });

  it('切换角色 lists the 7 she was last, the current one first, and closes the wheel before the new one is there', async () => {
    const characters = Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, name: `角色${i}` }));
    const { bridge, close, notice, open, press } = await wheelOn({ characters, character: characters[4]!, recent: ['c4', 'c8', 'c2'] });
    let answer!: (r: CharacterSwitchResult) => void;
    const to = vi.spyOn(bridge.character, 'switchTo').mockImplementation(() => new Promise((r) => { answer = r; }));
    await press('7');
    expect(labels()).toEqual(['1 角色4', '2 角色8', '3 角色2', '4 角色0', '5 角色1', '6 角色3', '7 角色5', '8 打开角色页']);
    expect(marked()).toEqual(['1 角色4']);
    await press('2');
    expect(to.mock.calls).toEqual([['c8']]);
    expect(close).toHaveBeenCalledTimes(1);
    await open();
    screen.getByRole('menuitem', { name: '4 隐藏' });
    await flush(async () => answer({ ok: false, stage: 'avatar', reason: 'load_failed' }));
    expect(notice).toHaveBeenLastCalledWith(expect.stringMatching(/^未能切换至 角色8/));
    await press('7', '1');
    expect(to).toHaveBeenCalledTimes(1);
  });

  it('切换角色 takes the current character back while another is on her way, and tells no failure of the one given up', async () => {
    const characters = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }];
    const { bridge, notice, open, press } = await wheelOn({ characters, character: characters[0]! });
    const running = await bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), () => heard.delete(cb)));
    const answers: ((r: CharacterSwitchResult) => void)[] = [];
    const to = vi.spyOn(bridge.character, 'switchTo').mockImplementation(() => new Promise((r) => answers.push(r)));
    await press('7', '2');
    await open();
    await flush(async () => heard.forEach((cb) => cb({ ...running, character: { ...running.character, switching: true } })));
    await press('7', '1');
    expect(to.mock.calls).toEqual([['b'], ['a']]);
    await flush(async () => answers.forEach((answer, i) => answer(i ? { ok: true } : { ok: false, stage: null, reason: 'superseded' })));
    expect(notice).not.toHaveBeenCalled();
  });

  it("asks for a new character's motions before it uses any", async () => {
    const { bridge, open, press, wheel } = await wheelOn({ plugins: ['light_ai'] });
    const running = await bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), () => heard.delete(cb)));
    const shows = (shown: string) => flush(async () => heard.forEach((cb) => cb({ ...running, character: { ...running.character, shown } })));
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValueOnce([]).mockReturnValue(new Promise(() => {}));
    await press('Escape');
    await open();
    await press('1', '2');
    expect(wheel().textContent).toContain('没有收礼动作');
    await shows('b');
    expect(wheel().textContent).not.toContain('没有收礼动作');
  });

  it('送礼物 is in 动作, with why she cannot take one', async () => {
    const { action, press, wheel } = await wheelOn({ plugins: ['light_ai'] });
    await press('1');
    expect(labels()).toEqual(['1 姿态', '2 送礼物']);
    await press('2');
    expect(wheel().textContent).toContain('没有收礼动作');
    expect(action).not.toHaveBeenCalled();
  });

  it('送礼物 gives a gift and no more without the game\'s art, and the one picked from the list with it', async () => {
    const { bridge, action, close, open, press } = await wheelOn({ plugins: ['light_ai'] });
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue([{ id: GIFT_IDS[0]!, missing: false } as AvatarAction]);
    await press('Escape');
    await open();
    await press('1', '2');
    expect(action.mock.calls).toEqual([['gift']]);
    await waitFor(() => expect(close).toHaveBeenCalledTimes(2));

    const words = (text: string) => ({ 'zh-Hans': text, en: `${text} en`, ja: `${text} ja` });
    const gifts: Gift[] = ['茶盒', '蛋糕'].map((name, i) => ({ id: `g${i}`, name: words(name), about: words(''), pick: '', topics: [], icon: `icons/g${i}.png` }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ gifts }));
    document.documentElement.dataset.kit = '';
    await open();
    await press('1', '2');
    const list = screen.getByRole('region', { name: '送礼物' });
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['茶盒', '蛋糕', '取消']);
    // Enter still down from the wheel: taking its default keeps the browser from clicking the gift that now has the focus.
    const first = within(list).getByRole('button', { name: '茶盒' });
    expect(document.activeElement).toBe(first);
    expect([true, false].map((repeat) => fireEvent.keyDown(first, { key: 'Enter', repeat }))).toEqual([false, true]);
    fireEvent.keyDown(list, { key: 'Escape' });
    await press('2');
    expect(action).toHaveBeenCalledTimes(1);
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: '蛋糕' })));
    expect(action).toHaveBeenLastCalledWith('gift', 'g1');
    await waitFor(() => expect(close).toHaveBeenCalledTimes(3));
  });

  it('送礼物 picked before the gifts are read waits for their list and gives nothing by itself', async () => {
    const { bridge, action, open, press } = await wheelOn({ plugins: ['light_ai'] });
    vi.spyOn(bridge.avatar, 'actions').mockResolvedValue([{ id: GIFT_IDS[0]!, missing: false } as AvatarAction]);
    let read!: (r: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((r) => { read = r; }));
    document.documentElement.dataset.kit = '';
    await press('Escape');
    await open();
    await press('1', '2');
    await flush(async () => read(Response.json({ gifts: [{ id: 'g0', name: { 'zh-Hans': '茶盒' }, icon: 'icons/g0.png' }] })));
    await waitFor(() => screen.getByRole('button', { name: '茶盒' }));
    expect(action).not.toHaveBeenCalled();
  });

  it('恢复着装 is in 动作 only while 衣装互动 is on and her look has garments', async () => {
    const { bridge, notice, press, push } = await wheelOn({ plugins: ['garment_pull'], garments: true });
    const putOn = vi.spyOn(bridge.avatar, 'putOn');
    await press('1');
    expect(labels()).toEqual(['1 姿态', '2 送礼物', '3 恢复着装']);
    await push({ ...STATE, plugins: ['garment_pull'] });
    expect(labels()).toHaveLength(2);
    await push({ ...STATE, plugins: [], garments: true });
    expect(labels()).toHaveLength(2);
    await push({ ...STATE, plugins: ['garment_pull'], garments: true });
    await press('3');
    expect(putOn).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenLastCalledWith('着装已恢复', true);
  });

  it('opens with a move of the held button that comes right after the command', async () => {
    const { command, wheel } = await wheelOn();
    await command({ kind: 'close' });
    await command({ kind: 'open', mode: 'ring', id: 9, at: { x: 200, y: 200 } }, { kind: 'ringPointer', phase: 'move', x: 0, y: -100 });
    wheel();
  });

  it('asks for her motions only while her renderer runs, and again when it is back', async () => {
    const { bridge, open, press, wheel } = await wheelOn({ plugins: ['light_ai'] });
    const running = await bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), () => heard.delete(cb)));
    // The runtime still names the character she showed last once her renderer has ended.
    const avatar = (state: RuntimeSnapshot['processes']['avatar']['state']) =>
      flush(async () => heard.forEach((cb) => cb({ ...running, processes: { ...running.processes, avatar: { ...running.processes.avatar, state } } })));
    const actions = vi.spyOn(bridge.avatar, 'actions').mockRejectedValue(new Error('disconnected'));
    await press('Escape');
    await open();
    await avatar('stopped');
    actions.mockClear();
    await press('Escape');
    await open();
    await press('1', '2');
    expect(wheel().textContent).toContain('没读到动作列表');
    expect(actions).not.toHaveBeenCalled();
    await avatar('running');
    expect(actions).toHaveBeenCalledTimes(1);
    actions.mockResolvedValue([]);
    await avatar('backoff');
    await avatar('running');
    expect(actions).toHaveBeenCalledTimes(2);
    expect(wheel().textContent).not.toContain('没读到动作列表');
  });

  it('opens her size, height and camera from one slot in full body', async () => {
    const { action, press } = await wheelOn({ framing: 'full' });
    await press('5');
    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(['1 调整全身', '2 重置位置', '3 自由活动', '4 拍照']);
    await press('1');
    expect(action.mock.calls).toEqual([['adjustCamera']]);
  });

  it('greys 调整全身 and 调整半身 when hidden or when the avatar renderer is not running', async () => {
    const hidden = await wheelOn({ framing: 'bust', hidden: true });
    await hidden.press('5', '1');
    expect(isDisabled(screen.getByRole('menuitem', { name: '1 调整半身' }))).toBe(true);
    expect(hidden.wheel().textContent).toContain('请先显示');
    expect(hidden.action).not.toHaveBeenCalled();
    cleanup();

    const away = await wheelOn({ framing: 'full' });
    const running = await away.bridge.app.runtime();
    const heard = new Set<(s: RuntimeSnapshot) => void>();
    vi.spyOn(away.bridge.app, 'onRuntime').mockImplementation((cb) => (heard.add(cb), () => heard.delete(cb)));
    await away.press('Escape');
    await away.open();
    await flush(async () => heard.forEach((cb) => cb({ ...running, processes: { ...running.processes, avatar: { ...running.processes.avatar, state: 'stopped' } } })));
    await away.press('5', '1');
    expect(isDisabled(screen.getByRole('menuitem', { name: '1 调整全身' }))).toBe(true);
    expect(away.wheel().textContent).toContain('角色画面尚未连接');
    expect(away.action).not.toHaveBeenCalled();
  });

  it('keeps upper-body adjustments, reset and photos reachable without full-body movement controls', async () => {
    const { action, press } = await wheelOn({ framing: 'bust' });
    await press('5');
    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual(['1 调整半身', '2 重置位置', '3 拍照']);
    await press('2');
    expect(action.mock.calls).toEqual([['resetPosition'], ['resetBoxes']]);
  });

  it('镜头与位置 leads to the settings of 立体窗口 while she stands in it', async () => {
    const { bridge, press } = await wheelOn({ framing: 'window' });
    const opened = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
    await press('5');
    expect(labels()).toEqual(['1 调整半身', '2 重置位置', '3 拍照', '4 立体窗口设置']);
    await press('4');
    expect(opened).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\/settings\?group=render&item=rnd\.bustWindow/));
  });

  it('shows her again from the same slot while she is hidden', async () => {
    const { action, press } = await wheelOn({ hidden: true });
    await press('4');
    expect(action.mock.calls).toEqual([['show']]);
  });

  it('the held right button opens 动作, then 舞蹈, by resting on them, and its release on a dance plays it', async () => {
    const { bridge, command, open } = await wheelOn();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [dance('mmd_love', '恋爱循环'), dance('mmd_jile', '极乐净土')] });
    vi.spyOn(bridge.dances, 'get').mockResolvedValue(shelf(['mmd_gone', 'mmd_jile']));
    const play = vi.spyOn(bridge.dances, 'play').mockResolvedValue({ ok: true });
    await open();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const move = async (x: number, y: number) => {
      await command({ kind: 'ringPointer', phase: 'move', x, y });
      await flush(() => vi.advanceTimersByTimeAsync(350));
    };
    await move(0, -100);
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await move(0, -100);
    expect(screen.getByRole('menuitem', { name: '1 极乐净土' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '2 恋爱循环' })).toBeTruthy();
    await command({ kind: 'ringPointer', phase: 'move', x: 71, y: -71 });
    await command({ kind: 'ringPointer', phase: 'move', x: 0, y: -100 });
    await command({ kind: 'ringPointer', phase: 'up', x: 0, y: -100, ms: 900 });
    expect(play).toHaveBeenCalledExactlyOnceWith({ start: 'mmd_jile' });
  });

  it('turning dance off closes its level and a late library read cannot replace the songs after it is on again', async () => {
    const off = { ...STATE, plugins: [] };
    const { bridge, press, push } = await wheelOn(off);
    let finish!: () => void;
    vi.spyOn(bridge.mmd, 'list')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ ok: true, entries: [dance('old', '旧曲')] }); }))
      .mockResolvedValue({ ok: true, entries: [dance('new', '新曲')] });
    await press('1');
    await push(STATE);
    await press('1');
    await push(off);
    expect(screen.getByRole('menuitem', { name: '1 姿态' })).toBeTruthy();
    await push(STATE);
    await press('1');
    await flush(async () => finish());
    expect(screen.getByRole('menuitem', { name: '1 新曲' })).toBeTruthy();
  });

  it.each([[null, '播放队列', undefined], ['mmd_love', '继续播放队列', { resume: true }]])('plays the queue from its start, or goes on where the last show stopped (%s)', async (resume, name, asks) => {
    const { bridge, open, press, wheel } = await wheelOn();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [dance('mmd_jile'), dance('mmd_love')] });
    vi.spyOn(bridge.dances, 'get').mockResolvedValue(shelf(['mmd_gone', 'mmd_jile', 'mmd_love'], resume));
    const play = vi.spyOn(bridge.dances, 'play').mockResolvedValue({ ok: true });
    await open();
    await press('1');
    expect(screen.getByRole('menuitem', { name: `2 ${name}` })).toBeTruthy();
    await press('ArrowRight', 'ArrowRight');
    if (resume) expect(wheel().textContent).toContain('从第 2 支继续');
    await press('2');
    expect(play.mock.calls).toEqual([asks ? [asks] : []]);
  });

  it('lists the dances only once the queue is read, and follows a change of the queue while it is open', async () => {
    const { bridge, open, press } = await wheelOn();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [dance('mmd_jile'), dance('mmd_love')] });
    let read!: () => void;
    vi.spyOn(bridge.dances, 'get').mockImplementation(() => new Promise((r) => { read = () => r(shelf(['mmd_jile'])); }));
    let change!: (s: DancesState) => void;
    vi.spyOn(bridge.dances, 'onChange').mockImplementation((cb) => ((change = cb), () => {}));
    const play = vi.spyOn(bridge.dances, 'play').mockResolvedValue({ ok: true });
    await open();
    await press('1', '1', '1');
    expect(play).not.toHaveBeenCalled();
    await flush(async () => read());
    expect(labels().slice(0, 2)).toEqual(['1 mmd_jile', '2 mmd_love']);
    await flush(async () => change(shelf(['mmd_love'])));
    await press('1');
    expect(play.mock.calls).toEqual([[{ start: 'mmd_love' }]]);
  });

  it('greys what it could not read of the dances and says so, not that the queue is empty', async () => {
    const { bridge, open, press, wheel } = await wheelOn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: true, entries: [dance('mmd_jile')] });
    vi.spyOn(bridge.dances, 'get').mockRejectedValue(new Error('config_unreadable'));
    await open();
    await press('1', 'ArrowRight', 'ArrowRight');
    const off = (name: string) => isDisabled(screen.getByRole('menuitem', { name }));
    expect([off('1 舞蹈'), off('2 播放队列')]).toEqual([false, true]);
    expect(wheel().textContent).toContain('没读到动作列表');
    expect(log).toHaveBeenCalled();
    vi.spyOn(bridge.mmd, 'list').mockResolvedValue({ ok: false, reason: 'failed', detail: '' });
    await open();
    await press('1');
    expect([off('1 舞蹈'), off('2 播放队列')]).toEqual([true, true]);
  });

  it('the held right button back on 舞蹈 over an empty slot opens it', async () => {
    const { command, press } = await wheelOn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const to = (phase: 'move' | 'up', x: number, y: number) => command({ kind: 'ringPointer', phase, x, y, ...(phase === 'up' && { ms: 900 }) } as DesktopCommand);
    await to('move', 0, -100);
    await flush(() => vi.advanceTimersByTimeAsync(350));
    screen.getByRole('menuitem', { name: '1 舞蹈' });
    await to('move', 0, 100);
    await to('move', 0, -100);
    await to('up', 0, -100);
    expect(screen.queryByRole('menuitem', { name: '1 舞蹈' })).toBeNull();
    await press('Escape');
    screen.getByRole('menuitem', { name: '1 舞蹈' });
  });

  it.each([['near a screen corner', 330, 320], ['near the screen bottom', 200, 340], ['with room around it', 200, 200]])('a right click whose hand shakes keeps the wheel and picks nothing, %s', async (_, x, y) => {
    const { action, command, close, wheel } = await wheelOn();
    await command({ kind: 'close' });
    await command({ kind: 'open', mode: 'ring', id: 1, at: { x, y } });
    // The wheel's box is not laid out here: its centre is the page's 0, 0, and the pointer rests where the wheel opened.
    const from = { x: x - Math.min(x, WHEEL_BOX - 188), y: y - Math.min(y, WHEEL_BOX - 188 - 8) };
    await flush(async () => void fireEvent.pointerMove(window, { clientX: from.x + 6, clientY: from.y + 6 }));
    await command({ kind: 'ringPointer', phase: 'move', x: from.x + 6, y: from.y + 6 });
    await command({ kind: 'ringPointer', phase: 'up', x: from.x + 6, y: from.y + 6, ms: 150 });
    expect(action).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(wheel().textContent).toContain('隐藏');
  });

  it('takes its keys with the focus on the page: a number in a level opened by a click, and Esc', async () => {
    const { action, close, open } = await wheelOn({ capture: true });
    const key = (k: string) => flush(async () => {
      (document.activeElement as HTMLElement).blur();
      fireEvent.keyDown(document.body, { key: k });
    });
    await flush(async () => void fireEvent.pointerDown(window, { button: 0, clientX: 0, clientY: 100 }));
    screen.getByRole('menuitem', { name: '1 调整全身' });
    await key('1');
    expect(action.mock.calls).toEqual([['adjustCamera']]);
    await open();
    close.mockClear();
    await key('Escape');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('Esc in 自定义时长 goes back to the wheel, which stays', async () => {
    const { close, press, wheel } = await wheelOn();
    await press('2', '4');
    await flush(async () => fireEvent.keyDown(screen.getByRole('spinbutton'), { key: 'Escape' }));
    expect(wheel()).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
  });

  it('停止 stops what she plays', async () => {
    const { action, press } = await wheelOn({ playing: 'mmd_lamb' });
    await press('1');
    expect(action.mock.calls).toEqual([['stopPlay']]);
  });

  it('结束协作 stops a share whose start is still waiting', async () => {
    const state: Partial<DesktopState> = { plugins: ['screen_live', 'dance'] };
    const { action, press, push, open } = await wheelOn(state);
    let started = () => {};
    action.mockImplementation((name, arg) => (name === 'collaborate' && arg === undefined ? new Promise<void>((r) => { started = r; }) : Promise.resolve()));
    await press('8', '1');
    await push({ ...STATE, ...state, live: { on: false, scope: 'window', phase: 'starting', receiving: false, pending: 0, ended: null } });
    await open();
    await press('8');
    expect(action.mock.calls).toEqual([['collaborate'], ['collaborate', 'stop']]);
    await flush(async () => started());
  });

  it.each<[DesktopState['plugins'], string[]]>([
    [['light_ai', 'dance'], ['1 更多功能']],
    [['dance', 'motion_generation', 'motion_capture', 'card_game', 'screen_live'], ['1 动作生成', '2 视频动捕', '3 打牌', '4 协作', '5 更多功能']],
  ])('功能 with %j on lists only that and 更多功能', async (plugins, slots) => {
    const { press } = await wheelOn({ plugins });
    await press('8');
    expect(screen.getAllByRole('menuitem').map((s) => s.getAttribute('aria-label'))).toEqual(slots);
  });

  it('打牌 leaves a game already on the table as it is', async () => {
    const { request, press } = await wheelOn({ plugins: ['card_game'] });
    request.mockResolvedValue({ status: 200, body: { game: { phase: 'play' } } } as never);
    await press('8', '1');
    expect(writes(request)).toEqual([]);
  });

  it('免打扰 starts for a time or until it is ended, and its one key ends either', async () => {
    const { request, notice, press, push, open } = await wheelOn();
    await press('2', '1');
    const [[path, timed]] = writes(request) as [[string, { on: boolean; until: number }]];
    expect(path).toBe('/observation/quiet');
    expect(timed.on).toBe(true);
    expect(timed.until - Date.now() / 1000).toBeCloseTo(30 * 60, -1);
    await waitFor(() => expect(notice).toHaveBeenLastCalledWith(expect.stringMatching(/^免打扰已开启 │ \d\d:\d\d 恢复$/), true));
    await open();
    await press('2', '5');
    expect(writes(request)[1]).toEqual(['/observation/quiet', { on: true }]);
    await waitFor(() => expect(notice).toHaveBeenLastCalledWith('免打扰已开启 │ 直到你结束', true));
    await push({ ...STATE, quiet: true });
    await open();
    await press('2');
    expect(writes(request)[2]).toEqual(['/observation/quiet', { on: false }]);
    await waitFor(() => expect(notice).toHaveBeenLastCalledWith('免打扰已结束', true));
  });

  it('a 免打扰 request on its way takes no second one, and its answer does not close a wheel opened since', async () => {
    const { request, notice, close, press, open, wheel } = await wheelOn();
    let answer = () => {};
    request.mockImplementation((method) => new Promise((r) => { if (method !== 'GET') answer = () => r({ status: 200, body: { quiet: true, quiet_until: null } } as never); }));
    await press('2', '1');
    await open();
    await press('2', '2');
    expect(writes(request)).toHaveLength(1);
    await flush(async () => answer());
    await waitFor(() => expect(notice).toHaveBeenCalled());
    expect(close).not.toHaveBeenCalled();
    expect(wheel()).toBeTruthy();
  });

  it('自定义时长 starts 免打扰 only for whole minutes 1–1440', async () => {
    const { request, press } = await wheelOn();
    await press('2', '4');
    const box = screen.getByRole('spinbutton', { name: '免打扰时长（分钟）' });
    expect(document.activeElement).toBe(box);
    for (const value of ['', '0', '1441', '1.5', '1,5']) {
      fireEvent.change(box, { target: { value } });
      expect(isDisabled(screen.getByRole('button', { name: '开始免打扰' })), value).toBe(true);
      fireEvent.keyDown(box, { key: 'Enter' });
    }
    expect(writes(request)).toEqual([]);
    fireEvent.change(box, { target: { value: '1,200' } });
    await flush(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    const [[path, body]] = writes(request) as [[string, { until: number }]];
    expect(path).toBe('/observation/quiet');
    expect(body.until - Date.now() / 1000).toBeCloseTo(1200 * 60, -1);
  });
});

describe('快速输入 under the bubble', () => {
  async function openInput() {
    const page = mount('bubble');
    const say = vi.spyOn(page.bridge.desktop, 'say');
    const openMain = vi.spyOn(page.bridge.window, 'openMain');
    const open = async () => {
      await page.command({ kind: 'open', mode: 'input', inputId: crypto.randomUUID() });
      return screen.findByRole<HTMLTextAreaElement>('textbox');
    };
    const type = (value: string) => void fireEvent.change(screen.getByRole('textbox'), { target: { value } });
    const key = (k: string) => flush(async () => fireEvent.keyDown(screen.getByRole('textbox'), { key: k }));
    return { say, openMain, open, type, key, box: await open() };
  }

  it('a failed send keeps the text, and 重试发送 sends it again', async () => {
    const { say, type, key, box } = await openInput();
    say.mockResolvedValue({ ok: false, reason: 'kernel' });
    type('你好');
    await key('Enter');
    expect((await screen.findByRole('alert')).textContent).toContain('已保留输入内容');
    expect(box.value).toBe('你好');
    await flush(async () => fireEvent.click(screen.getByRole('button', { name: /重试发送/ })));
    expect(say.mock.calls).toEqual([1, 2].map(() => [{ answering: '', text: '你好', attachWindow: false, surface: 'quick_input' }]));
  });

  it('sends 8000 characters; one more stays in the box, with why', async () => {
    const { say, type, key } = await openInput();
    type('长'.repeat(8001));
    expect(screen.getByRole('alert').textContent).toContain('内容超过 8000 个字符');
    await key('Enter');
    expect(say).not.toHaveBeenCalled();
    type('长'.repeat(8000));
    await key('Enter');
    expect(say).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '长'.repeat(8000) }));
  });

  it('a draft put away by esc is there on the next open, until it is sent', async () => {
    const { open, type, key } = await openInput();
    type('没写完的话');
    await key('Escape');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect((await open()).value).toBe('没写完的话');
    await key('Enter');
    await key('Escape');
    expect((await open()).value).toBe('');
  });

  it('Escape closes and ⌘J opens chat even when focus is on another control in the box', async () => {
    const { open, openMain } = await openInput();
    const mic = () => screen.getByRole('button', { name: '语音输入' });
    await flush(async () => fireEvent.keyDown(mic(), { key: 'Escape' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    await open();
    await flush(async () => fireEvent.keyDown(mic(), { key: 'j', metaKey: true }));
    expect(openMain).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
