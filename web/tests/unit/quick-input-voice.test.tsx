import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false, freeRoam: false, quietUntil: null, dock: { open: false, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  plugins: ['light_ai', 'screen_reading'],
};

async function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const watchers = new Set<(s: DesktopState) => void>();
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    watchers.add(cb);
    queueMicrotask(() => cb(STATE));
    return () => watchers.delete(cb);
  });
  window.location.hash = '#/bubble?mode=input&still=1';
  render(<BubbleRoot />);
  await screen.findByRole('dialog', { name: '快速输入' });
  return {
    say: vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: true }),
    talk: vi.spyOn(bridge.desktop, 'action').mockResolvedValue(),
    push: (s: DesktopState) => act(async () => watchers.forEach((cb) => cb(s))),
  };
}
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

it('语音输入 records from one click to the next, and lets go when native ends the recording on its own', async () => {
  const { talk, push } = await mount();
  await press('语音输入');
  await press('录音中，点击发送');
  expect(talk.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  await press('语音输入');
  await push({ ...STATE, dock: { ...STATE.dock, talking: true } });
  await push(STATE);
  expect(screen.getByRole('button', { name: '语音输入' }).getAttribute('aria-pressed')).not.toBe('true');
});

it('closing the box while it records ends the recording', async () => {
  const { talk } = await mount();
  await press('语音输入');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  await vi.waitFor(() => expect(talk.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]));
});
