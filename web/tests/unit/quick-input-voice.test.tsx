import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopCommand } from '../../src/bridge/desktop';
import type { DesktopState } from '../../src/bridge/protocol';
import { useSend } from '../../src/surfaces/desktop/cmd/input/sendStore';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  useSend.setState({ draft: '', sending: null, failure: null });
});

const STATE: DesktopState = {
  freeRoam: false, quiet: false, quietUntil: null, dock: { open: false, side: 'right', compact: false },
  hidden: false, gpuLoad: null, tts: 'ready', character: { id: 'voice_a', name: '示例甲' }, characters: [], hotkeys: {},
  pips: { voice: 'on' },
  plugins: ['light_ai', 'screen_reading'],
};

const tell = new Set<(c: DesktopCommand) => void>();

async function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const watchers = new Set<(s: DesktopState) => void>();
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    watchers.add(cb);
    queueMicrotask(() => cb(STATE));
    return () => watchers.delete(cb);
  });
  tell.clear();
  const onCommand = bridge.desktop.onCommand.bind(bridge.desktop);
  vi.spyOn(bridge.desktop, 'onCommand').mockImplementation((cb) => {
    tell.add(cb);
    const off = onCommand(cb);
    return () => (tell.delete(cb), off());
  });
  window.location.hash = '#/bubble?mode=input&still=1';
  render(<BubbleRoot />);
  await screen.findByRole('dialog', { name: '快速输入' });
  return {
    say: vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: true }),
    dictate: vi.spyOn(bridge.desktop, 'dictate'),
    push: (s: DesktopState) => act(async () => watchers.forEach((cb) => cb(s))),
  };
}
/** The shell's word that the user clicked elsewhere or pressed the shortcut again; whether the box is still there. */
async function leave(from: 'outside' | 'hotkey') {
  await act(async () => tell.forEach((cb) => cb({ kind: 'leaveInput', inputId: 'any', from })));
  return screen.queryByRole('dialog', { name: '快速输入' }) !== null;
}
const field = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const press = (name: string) => act(async () => fireEvent.click(screen.getByRole('button', { name })));

it('附上当前窗口 sends the window with the line, and not once 屏幕识读 is turned off', async () => {
  for (const allowed of [true, false]) {
    const { say, push } = await mount();
    await press('附上当前窗口');
    if (!allowed) await push({ ...STATE, plugins: ['light_ai'] });
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: '这是什么' } });
    await act(async () => fireEvent.keyDown(box, { key: 'Enter' }));
    expect(say).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '这是什么', attachWindow: allowed }));
    cleanup();
  }
});

it('a click elsewhere closes an empty box alone; the shortcut and ✕ close it with a draft, which stays', async () => {
  await mount();
  expect(await leave('outside')).toBe(false);
  cleanup();
  for (const how of ['shortcut', '✕']) {
    await mount();
    fireEvent.change(field(), { target: { value: '写了一半' } });
    expect(await leave('outside')).toBe(true);
    if (how === '✕') await press('关闭');
    else await leave('hotkey');
    expect(screen.queryByRole('dialog', { name: '快速输入' })).toBeNull();
    expect(useSend.getState().draft).toBe('写了一半');
    cleanup();
    useSend.setState({ draft: '' });
  }
  const { dictate } = await mount();
  await press('附上当前窗口');
  expect(await leave('outside')).toBe(true);
  await press('附上当前窗口');
  dictate.mockReturnValue(new Promise(() => {}));
  fireEvent.pointerDown(screen.getByRole('button', { name: '语音输入' }), { button: 0, pointerId: 1 });
  expect(await leave('outside')).toBe(true);
});

it('语音输入 tells its press and release and puts the words at the cursor; Enter while it records ends it and sends nothing yet', async () => {
  const { say, dictate } = await mount();
  await press('附上当前窗口');
  fireEvent.change(field(), { target: { value: '记一下：。别忘了' } });
  field().setSelectionRange(4, 4);
  let heard = (_: string) => {};
  dictate.mockImplementation((phase) => (phase === 'down' ? new Promise((resolve) => (heard = resolve)) : Promise.resolve('')));
  const mic = screen.getByRole('button', { name: '语音输入' });
  fireEvent.pointerDown(mic, { button: 0, pointerId: 1 });
  fireEvent.pointerUp(mic, { button: 0, pointerId: 1 });
  fireEvent.click(mic, { detail: 1 });
  await act(async () => fireEvent.keyDown(field(), { key: 'Enter' }));
  expect(dictate.mock.calls).toEqual([['down'], ['up'], ['end']]);
  await act(async () => heard('明天下午三点开会'));
  expect(say).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '语音输入' }).getAttribute('aria-pressed')).not.toBe('true');
  await act(async () => fireEvent.keyDown(field(), { key: 'Enter' }));
  expect(say).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '记一下：明天下午三点开会。别忘了', attachWindow: true }));
});

it('closing the box while it records ends the recording and keeps the words for the next box', async () => {
  const { dictate } = await mount();
  let heard = (_: string) => {};
  dictate.mockImplementation((phase) => (phase === 'down' ? new Promise((resolve) => (heard = resolve)) : Promise.resolve('')));
  fireEvent.change(field(), { target: { value: '写了一半，' } });
  await press('语音输入');
  fireEvent.keyDown(field(), { key: 'Escape' });
  await vi.waitFor(() => expect(dictate.mock.calls).toEqual([['down'], ['up'], ['end']]));
  await act(async () => heard('明天下午三点开会'));
  expect(useSend.getState().draft).toBe('写了一半，明天下午三点开会');
});
