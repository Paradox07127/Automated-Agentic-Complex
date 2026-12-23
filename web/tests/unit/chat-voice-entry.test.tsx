import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';
import { switchRoute } from '../../src/shell/switches';
import { toast } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

vi.mock('../../src/shell/toast', async (original) => ({ ...(await original<typeof import('../../src/shell/toast')>()), toast: vi.fn() }));

const props: ComposerProps = {
  history: false,
  busy: false,
  kernel: null,
  failed: null,
  sending: false,
  onSend: async () => 'sent' as const,
  onResend: () => {},
  onDiscardFailed: () => {},
  onRecheck: () => {},
};

/** The fake bridge with `desktop.action` recorded and `pips.voice` as given. */
function shell(voice: DesktopState['pips']['voice'] = 'on') {
  const base = createFakeBridge({ surface: 'main', still: true });
  const action = vi.fn(async (_name: string, _arg?: string) => {});
  const onState: typeof base.desktop.onState = (cb) => base.desktop.onState((s) => cb({ ...s, pips: { ...s.pips, voice } }));
  window.agenticComplex = { ...base, desktop: { ...base.desktop, action, onState } };
  return action;
}

const mic = () => document.querySelector<HTMLButtonElement>('[data-mic] button')!;

beforeEach(() => {
  pluginsOn();
  HTMLElement.prototype.setPointerCapture = () => {};
});
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
});

describe('语音输入 in the chat input bar', () => {
  it('starts talking at the press and stops at the release, once each', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    expect(mic().getAttribute('aria-label')).toBe('语音输入');
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    expect(action.mock.calls).toEqual([['talk', 'start']]);
    expect(mic().getAttribute('aria-pressed')).toBe('true');
    expect(mic().getAttribute('aria-label')).toBe('录音中…松开发送');
    fireEvent.pointerUp(mic(), { button: 0, pointerId: 1 });
    fireEvent.lostPointerCapture(mic(), { pointerId: 1 });
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    expect(mic().getAttribute('aria-pressed')).toBe('false');
  });

  it('holds with Space while focused: a repeat does not start again', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.keyDown(mic(), { key: ' ' });
    fireEvent.keyDown(mic(), { key: ' ', repeat: true });
    fireEvent.keyUp(mic(), { key: ' ' });
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  });

  it('a Space hold ends when focus moves on and Space is let go elsewhere', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.keyDown(mic(), { key: ' ' });
    const box = screen.getByRole('textbox', { name: '消息' });
    box.focus();
    fireEvent.keyUp(box, { key: ' ' });
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  });

  it('stops a recording still held when the input bar goes', async () => {
    const action = shell();
    const view = render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    view.unmount();
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  });

  it('a press the shell could not start says so and offers to copy the diagnostics', async () => {
    vi.mocked(toast).mockClear();
    const base = createFakeBridge({ surface: 'main', still: true });
    const action = vi.fn(async () => {
      throw new Error('helper gone');
    });
    const appAction = vi.fn(async () => {});
    const onState: typeof base.desktop.onState = (cb) => base.desktop.onState((s) => cb({ ...s, pips: { ...s.pips, voice: 'on' } }));
    window.agenticComplex = { ...base, desktop: { ...base.desktop, action, onState }, app: { ...base.app, action: appAction } };
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    const [message, opts] = vi.mocked(toast).mock.calls[0]!;
    expect(message).toBe('未能启动语音输入，原因未知。可复制诊断信息反馈');
    expect(opts?.action?.label).toBe('复制诊断信息');
    opts?.action?.onClick?.();
    await waitFor(() => expect(appAction).toHaveBeenCalledWith('copy_diagnostics'));
  });

  it('a press the shell refused says why, not that the cause is unknown', async () => {
    vi.mocked(toast).mockClear();
    const action = shell();
    action.mockImplementation(async (_name: string, phase?: string) => {
      if (phase === 'start') throw Object.assign(new Error('declined'), { code: 'declined', detail: '语音识别模型仍在下载，下载完成后再按住说话' });
    });
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast).mock.calls[0]![0]).toBe('语音识别模型仍在下载，下载完成后再按住说话');
    expect(mic().getAttribute('aria-pressed')).toBe('false');
  });

  it('with no microphone a press that did not start says the microphone is missing, before a missing model, and offers the microphone row', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { enumerateDevices: async () => [{ kind: 'audiooutput' }], addEventListener: () => {}, removeEventListener: () => {} },
    });
    try {
      vi.mocked(toast).mockClear();
      const action = shell();
      const modelNeeded = '需要先下载语音识别模型。在角色旁的卡片上选择「下载」，然后按住说话';
      action.mockImplementationOnce(async () => {
        throw Object.assign(new Error('declined'), { code: 'declined', detail: modelNeeded });
      });
      action.mockImplementationOnce(async () => {
        throw new Error('helper gone');
      });
      render(<Composer {...props} />);
      await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
      await new Promise((r) => setTimeout(r, 0));
      for (const n of [1, 2]) {
        fireEvent.pointerDown(mic(), { button: 0, pointerId: n });
        await waitFor(() => expect(toast).toHaveBeenCalledTimes(n));
        const [message, opts] = vi.mocked(toast).mock.calls[n - 1]!;
        expect(message).toBe('没有找到麦克风，语音输入没有开始。连接麦克风后再按住说话，或在「功能 › 语音」选用另一个麦克风');
        expect(opts?.action?.label).toBe('选择麦克风');
        opts?.action?.onClick?.();
        expect(window.location.hash).toBe(`#${navRoute({ page: 'features', item: 'micDevice' })}`);
      }
    } finally {
      delete (navigator as { mediaDevices?: unknown }).mediaDevices;
    }
  });

  it('a release the shell refused says why nothing was sent; a sent one or a refusal with nothing to say stays quiet', async () => {
    vi.mocked(toast).mockClear();
    const action = shell();
    let why: string | null = '按住时长不足 0.3 秒';
    action.mockImplementation(async (_name: string, phase?: string) => {
      if (phase === 'stop' && why !== null) throw Object.assign(new Error('declined'), { code: 'declined', detail: why });
    });
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    fireEvent.pointerUp(mic(), { button: 0, pointerId: 1 });
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast).mock.calls[0]![0]).toBe('按住时长不足 0.3 秒');
    for (const next of [null, '']) {
      why = next;
      fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
      fireEvent.pointerUp(mic(), { button: 0, pointerId: 1 });
    }
    expect(action).toHaveBeenCalledTimes(6);
    await new Promise((r) => setTimeout(r, 0));
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('with the voice plug-in off says so, does not talk, and a click opens its card on 功能', async () => {
    setPlugins({ 'plugins.light_ai': true, 'plugins.voice': false });
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBe('true'));
    expect(document.getElementById(mic().getAttribute('aria-describedby')!)?.textContent).toBe('已关闭：请在「功能」开启「语音」');
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    fireEvent.keyDown(mic(), { key: ' ' });
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(mic());
    expect(window.location.hash).toBe(`#${navRoute(switchRoute('voice'))}`);
  });

  it('without microphone permission says so and a click opens the permission row', async () => {
    const action = shell('denied');
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBe('true'));
    expect(document.getElementById(mic().getAttribute('aria-describedby')!)?.textContent).toContain('缺少麦克风权限');
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(mic());
    expect(window.location.hash).toBe(`#${navRoute({ page: 'settings', group: 'privacy', item: 'microphone' })}`);
  });
});
