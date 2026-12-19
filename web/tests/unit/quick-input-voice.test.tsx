import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { QuickInputBox } from '../../src/surfaces/desktop/cmd/input/QuickInputBox';
import { stubMatchMedia } from './mediaStub';

// 快速输入 under the bubble: no key hints; 语音输入 (while push-to-talk is on, `pips.voice`), 附上当前窗口 (while 屏幕识读 is
// on) and 发送消息 are keys in the one capsule; once a line is out the 通讯窗's input has 结束 beside it.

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

async function mount(hotkeys: Record<string, string>, voice: DesktopState['pips']['voice'] = 'on', plugins: DesktopState['plugins'] = ['light_ai', 'screen_reading']) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
    queueMicrotask(() => cb({ ...STATE, hotkeys, plugins, pips: { ...STATE.pips, voice } }));
    return () => {};
  });
  window.location.hash = '#/bubble?mode=input&still=1';
  render(<BubbleRoot />);
  return screen.findByRole('dialog', { name: '快速输入' });
}

describe('快速输入 controls', () => {
  it('shows no key hints; 语音输入, 附上当前窗口 and 发送消息 are keys in the one capsule, with no 无痕对话', async () => {
    const dialog = await mount({ hk_ptt: '右⌥', hk_quick: '⌃Space' });
    expect(dialog.querySelectorAll('kbd')).toHaveLength(0);
    expect(within(dialog).queryByText(/按住/)).toBeNull();
    const capsule = within(dialog).getByRole('textbox').closest('[data-stub="InputCapsule"]');
    expect(capsule).not.toBeNull();
    for (const name of ['语音输入', '附上当前窗口']) {
      const b = within(dialog).getByRole('button', { name });
      expect(b.getAttribute('data-shape')).toBe('disc');
      expect(b.closest('[data-stub="InputCapsule"]')).toBe(capsule);
    }
    expect(within(dialog).getByRole('button', { name: '发送消息' }).closest('[data-stub="InputCapsule"]')).toBe(capsule);
    expect(within(dialog).queryByRole('button', { name: '无痕对话' })).toBeNull();
  });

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

  it('leaves 附上当前窗口 out while 屏幕识读 is off', async () => {
    const dialog = await mount({}, 'on', ['light_ai']);
    expect(within(dialog).queryByRole('button', { name: /^附上当前窗口/ })).toBeNull();
  });

  it('once a line is out, 结束 beside the input closes the 通讯窗 and hands the key back', async () => {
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

  it('⌘J opens the chat page', async () => {
    const dialog = await mount({});
    const open = vi.spyOn(window.agenticComplex!.window, 'openMain');
    fireEvent.keyDown(within(dialog).getByRole('textbox'), { key: 'j', metaKey: true });
    expect(open).toHaveBeenCalledWith(expect.stringContaining('chat'));
  });

  it('surfaces plugin_off from GET /character/runtime before the user submits', async () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = bridge;
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => {
      queueMicrotask(() => cb({ ...STATE, plugins: [] }));
      return () => {};
    });
    const orig = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
      if (path.startsWith('/character/runtime')) {
        return { status: 409, body: { error: 'plugin_off', plugin: 'light_ai' }, error: { code: 'plugin_off' } };
      }
      return orig(method, path, body, headers);
    });
    window.location.hash = '#/bubble?mode=input&still=1';
    render(<BubbleRoot />);
    const dialog = await screen.findByRole('dialog', { name: '快速输入' });
    expect(await within(dialog).findByText('所需功能已关闭，请在「功能」开启后重试')).toBeTruthy();
  });
});

describe('快速输入 theme', () => {
  it('the capsule is light in both themes; the box alone takes the page theme, the error rows a dark tips card', async () => {
    const dialog = await mount({});
    expect(within(dialog).getByRole('textbox').closest('[data-theme]')?.getAttribute('data-theme')).toBe('light');
    expect(dialog.closest('[data-theme]:not(html)')).toBeNull();
    cleanup();
    render(
      <QuickInputBox role="示例甲" kind="capsule" text="" onText={() => {}} attach={false} onAttach={() => {}}
        error={{ ok: false, reason: 'kernel' }} sending={false} onSend={() => {}} onClose={() => {}} onRestartBackend={() => {}}
        onRecheck={() => {}} onOpenChat={() => {}} />,
    );
    expect(screen.getByRole('dialog', { name: '快速输入' }).closest('[data-theme]:not(html)')).toBeNull();
    expect(screen.getByRole('alert').closest('[data-theme]')?.getAttribute('data-theme')).toBe('dark');
  });
});

describe('快速输入 field', () => {
  it('⏎ sends, ⇧⏎ does not, esc closes', () => {
    const onSend = vi.fn();
    const onClose = vi.fn();
    render(
      <QuickInputBox role="示例甲" kind="capsule" text="帮我看看" onText={() => {}} attach={false}
        error={null} sending={false} onSend={onSend} onClose={onClose} onRestartBackend={() => {}} onRecheck={() => {}} onOpenChat={() => {}} />,
    );
    const ta = screen.getByRole('textbox', { name: '对 示例甲 说的话' });
    fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith({ text: '帮我看看', attachWindow: false, noMemory: false });
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
