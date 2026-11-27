import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { QuickInputBox } from '../../src/surfaces/desktop/cmd/input/QuickInputBox';
import { stubMatchMedia } from './mediaStub';

// 快速输入 under the bubble: no key hints; 附上当前窗口, 无痕对话 and, while push-to-talk is on (`pips.voice`), 语音输入 are icons
// beside 发送消息.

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
  plugins: ['light_ai'],
};

async function mount(hotkeys: Record<string, string>, voice: DesktopState['pips']['voice'] = 'on') {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    queueMicrotask(() => cb({ ...STATE, hotkeys, pips: { ...STATE.pips, voice } }));
    return () => {};
  });
  window.location.hash = '#/bubble?mode=input&still=1';
  render(<BubbleRoot />);
  return screen.findByRole('dialog', { name: '快速输入' });
}

describe('快速输入 controls', () => {
  it('shows no key hints, and its options are icon buttons in the row of 发送消息', async () => {
    const dialog = await mount({ hk_ptt: '右⌥', hk_quick: '⌃Space' });
    expect(dialog.querySelectorAll('kbd')).toHaveLength(0);
    expect(within(dialog).queryByText(/按住/)).toBeNull();
    const send = within(dialog).getByRole('button', { name: '发送消息' });
    for (const name of [/^附上当前窗口/, '无痕对话', '语音输入']) {
      const b = within(dialog).getByRole('button', { name });
      expect(b.querySelector('svg')).not.toBeNull();
      expect(b.textContent).toBe('');
      expect(b.closest('[data-row="send"]')).toBe(send.closest('[data-row="send"]'));
    }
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

  it('opens the chat page from the head', async () => {
    const dialog = await mount({});
    const open = vi.spyOn(window.agenticComplex!.window, 'openMain');
    fireEvent.click(within(dialog).getByRole('button', { name: '打开对话页' }));
    expect(open).toHaveBeenCalledWith(expect.stringContaining('chat'));
  });
});

describe('快速输入 theme', () => {
  it('the box takes the page theme; the error rows stay a dark tips card', async () => {
    const dialog = await mount({});
    expect(dialog.closest('[data-theme]:not(html)')).toBeNull();
    cleanup();
    render(
      <QuickInputBox role="示例甲" text="" onText={() => {}} attach={false} noMemory={false} onAttach={() => {}} onNoMemory={() => {}}
        error={{ ok: false, reason: 'kernel' }} sending={false} onSend={() => {}} onClose={() => {}} onRestartBackend={() => {}}
        onRecheck={() => {}} onOpenChat={() => {}} />,
    );
    expect(screen.getByRole('dialog', { name: '快速输入' }).closest('[data-theme]:not(html)')).toBeNull();
    expect(screen.getByRole('alert').closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
  });
});

describe('快速输入 field', () => {
  it('is the shared TextArea in its desktop look: ⏎ sends, ⇧⏎ and a composing ⏎ do not, esc closes', () => {
    const onSend = vi.fn();
    const onClose = vi.fn();
    render(
      <QuickInputBox role="示例甲" text="帮我看看" onText={() => {}} attach={false} noMemory={false} onNoMemory={() => {}}
        error={null} sending={false} onSend={onSend} onClose={onClose} onRestartBackend={() => {}} onRecheck={() => {}} onOpenChat={() => {}} />,
    );
    const ta = screen.getByRole('textbox', { name: '对 示例甲 说的话' });
    const field = ta.closest('[data-stub="TextArea"]');
    expect(field?.hasAttribute('data-hud')).toBe(true);
    fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(ta, { key: 'Enter', keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith({ text: '帮我看看', attachWindow: false, noMemory: false });
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
