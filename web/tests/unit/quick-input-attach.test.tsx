import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// 快速输入's 附上当前窗口 follows 屏幕识读, and its notice over the input names an ability turned off apart from one not reached.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false,
  clickThroughAll: false,
  freeRoam: false,
  quietUntil: null,
  dock: { open: false, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' },
  characters: [{ id: 'voice_a', name: '示例甲' }],
  screens: [{ id: '1', name: '内建显示器', current: true }],
  hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  computerUseActive: false,
  plugins: ['light_ai', 'screen_reading'],
};

function mount(hash = '#/bubble?mode=input&still=1', setup: (b: ReturnType<typeof createFakeBridge>) => void = () => {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  setup(bridge);
  let send: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    send = cb;
    queueMicrotask(() => cb(STATE));
    return () => {};
  });
  window.location.hash = hash;
  render(<BubbleRoot />);
  return { bridge, push: (s: DesktopState) => act(async () => send(s)) };
}

describe('快速输入 attach and notices', () => {
  it('a window attached before 屏幕识读 was turned off is not sent', async () => {
    const { bridge, push } = mount();
    const dialog = await screen.findByRole('dialog', { name: '快速输入' });
    const say = vi.spyOn(bridge.desktop, 'say').mockResolvedValue({ ok: true });
    fireEvent.click(within(dialog).getByRole('button', { name: '附上当前窗口' }));
    await push({ ...STATE, plugins: ['light_ai'] });
    expect(within(dialog).queryByRole('button', { name: '附上当前窗口' })).toBeNull();
    const ta = within(dialog).getByRole('textbox');
    fireEvent.change(ta, { target: { value: '这是什么' } });
    await act(async () => fireEvent.keyDown(ta, { key: 'Enter' }));
    expect(say).toHaveBeenCalledWith(expect.objectContaining({ text: '这是什么', attachWindow: false }));
  });
});
