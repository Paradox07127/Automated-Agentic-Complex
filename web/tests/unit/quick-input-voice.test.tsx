import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand, DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// 快速输入 under the bubble: no key hints; 语音输入 (while push-to-talk is on, `pips.voice`), 附上当前窗口 (while 屏幕识读 is
// on, and not sent once it is off) and 发送消息 are keys in the one capsule; once a line is out the 通讯窗's input has 结束 beside it.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false,
  freeRoam: false,
  quietUntil: null,
  dock: { open: false, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' },
  characters: [{ id: 'voice_a', name: '示例甲' }],
  screens: [{ id: '1', name: '内建显示器', current: true }],
  hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  plugins: ['light_ai'],
};

/** The bubble page's command listeners, to open 快速输入 again as native's hotkey does. */
const commands = new Set<(c: DesktopCommand) => void>();
const reopen = () => act(async () => commands.forEach((cb) => cb({ kind: 'open', mode: 'input' })));
/** The bubble page's state listeners, to push a desktop state as native does. */
const watchers = new Set<(s: DesktopState) => void>();
const push = (s: DesktopState) => act(async () => watchers.forEach((cb) => cb(s)));

async function mount(hotkeys: Record<string, string>, voice: DesktopState['pips']['voice'] = 'on', plugins: DesktopState['plugins'] = ['light_ai', 'screen_reading']) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    watchers.add(cb);
    queueMicrotask(() => cb({ ...STATE, hotkeys, plugins, pips: { ...STATE.pips, voice } }));
    return () => watchers.delete(cb);
  });
  const onCommand = bridge.desktop.onCommand;
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    commands.add(cb);
    const off = onCommand(cb);
    return () => {
      commands.delete(cb);
      off();
    };
  });
  window.location.hash = '#/bubble?mode=input&still=1';
  render(<BubbleRoot />);
  return screen.findByRole('dialog', { name: '快速输入' });
}

describe('快速输入 controls', () => {
  it('附上当前窗口 beside the capsule sends the next line with the current window', async () => {
    const dialog = await mount({});
    const say = vi.spyOn(window.agenticComplex!.desktop, 'say').mockResolvedValue({ ok: true });
    const look = within(dialog).getByRole('button', { name: '附上当前窗口' });
    fireEvent.click(look);
    expect(look.getAttribute('aria-pressed')).toBe('true');
    const ta = within(dialog).getByRole('textbox');
    fireEvent.change(ta, { target: { value: '这是什么' } });
    await act(async () => fireEvent.keyDown(ta, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith(expect.objectContaining({ text: '这是什么', attachWindow: true }));
  });

  it('a window attached before 屏幕识读 was turned off is not sent', async () => {
    const dialog = await mount({});
    const say = vi.spyOn(window.agenticComplex!.desktop, 'say').mockResolvedValue({ ok: true });
    fireEvent.click(within(dialog).getByRole('button', { name: '附上当前窗口' }));
    await push(STATE);
    expect(within(dialog).queryByRole('button', { name: '附上当前窗口' })).toBeNull();
    const ta = within(dialog).getByRole('textbox');
    fireEvent.change(ta, { target: { value: '这是什么' } });
    await act(async () => fireEvent.keyDown(ta, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith(expect.objectContaining({ text: '这是什么', attachWindow: false }));
  });

  it('once a line is out, 结束 beside the input closes the 通讯窗, hands the key back, and the next open is a new capsule', async () => {
    const dialog = await mount({});
    expect(within(dialog).queryByRole('button', { name: '结束' })).toBeNull();
    vi.spyOn(window.agenticComplex!.desktop, 'say').mockResolvedValue({ ok: true });
    const ta = within(dialog).getByRole('textbox');
    fireEvent.change(ta, { target: { value: '你好' } });
    await act(async () => fireEvent.keyDown(ta, { key: 'Enter' }));
    const end = await screen.findByRole('button', { name: '结束' });
    expect(end.closest('[data-comm]')?.getAttribute('data-stub')).toBe('CommFloat');
    const release = vi.spyOn(window.agenticComplex!.window, 'releaseKey');
    fireEvent.click(end);
    expect(release).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
    // Opened again, it is a new capsule with its keys, not the ended talk.
    await reopen();
    const again = await screen.findByRole('dialog', { name: '快速输入' });
    within(again).getByRole('button', { name: '语音输入' });
    within(again).getByRole('button', { name: '附上当前窗口' });
    expect(screen.queryByRole('button', { name: '结束' })).toBeNull();
  });

  it('leaves 语音输入 out while push-to-talk is off or the microphone is denied', async () => {
    for (const voice of ['off', 'denied'] as const) {
      const dialog = await mount({ hk_ptt: '右⌥' }, voice);
      expect(within(dialog).queryByRole('button', { name: '语音输入' })).toBeNull();
      cleanup();
    }
  });

  it('语音输入 records from one click to the next', async () => {
    const dialog = await mount({});
    const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '语音输入' })));
    expect(action).toHaveBeenLastCalledWith('talk', 'start');
    const live = within(dialog).getByRole('button', { name: '录音中，点击发送' });
    expect(live.getAttribute('aria-pressed')).toBe('true');
    await act(async () => fireEvent.click(live));
    expect(action).toHaveBeenLastCalledWith('talk', 'stop');
  });

  it('语音输入 with no microphone does not start and says why under the capsule, as the chat page does, until one is connected', async () => {
    let devices = [{ kind: 'audiooutput' }];
    const changed = new Set<() => void>();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: async () => devices, addEventListener: (_: string, cb: () => void) => changed.add(cb), removeEventListener: (_: string, cb: () => void) => changed.delete(cb) },
    });
    const notice = '没有找到麦克风，语音输入没有开始。连接麦克风后再按住说话，或在「功能 › 语音」选用另一个麦克风';
    try {
      const dialog = await mount({});
      const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue();
      await act(async () => new Promise((r) => setTimeout(r, 0)));
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '语音输入' })));
      within(dialog).getByText(notice);
      expect(within(dialog).getByRole('button', { name: '语音输入' }).getAttribute('aria-pressed')).not.toBe('true');
      expect(action.mock.calls.filter(([name]) => name === 'talk')).toEqual([]);
      // A microphone connected, the next click records and the notice goes.
      devices = [{ kind: 'audioinput' }];
      await act(async () => changed.forEach((cb) => cb()));
      await act(async () => new Promise((r) => setTimeout(r, 0)));
      await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '语音输入' })));
      expect(action.mock.calls.filter(([name]) => name === 'talk')).toEqual([['talk', 'start']]);
      within(dialog).getByRole('button', { name: '录音中，点击发送' });
      expect(within(dialog).queryByText(notice)).toBeNull();
    } finally {
      delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it('语音输入 lets go when native ends the recording on its own', async () => {
    const dialog = await mount({}, 'on', ['light_ai']);
    const action = vi.spyOn(window.agenticComplex!.desktop, 'action').mockResolvedValue();
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: '语音输入' })));
    await push({ ...STATE, dock: { ...STATE.dock, talking: true } });
    within(dialog).getByRole('button', { name: '录音中，点击发送' });
    // The microphone went, or the silence after speech ran out.
    await push(STATE);
    expect(within(dialog).getByRole('button', { name: '语音输入' }).getAttribute('aria-pressed')).not.toBe('true');
    expect(action.mock.calls.filter(([name]) => name === 'talk')).toEqual([['talk', 'start']]);
  });
});
