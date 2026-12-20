import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';
import { switchRoute } from '../../src/shell/switches';
import { pluginsOn, pluginsReset } from './plugins';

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
  const action = vi.fn(async () => {});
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

  it('with 此轮不记录 on says why and does not talk; turned off again it talks', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    const toggle = () => {
      fireEvent.click(screen.getByRole('button', { name: '附加' }));
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '此轮不记录' }));
      fireEvent.keyDown(document, { key: 'Escape' });
    };
    toggle();
    expect(mic().getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(mic().getAttribute('aria-describedby')!)?.textContent).toBe('开启「此轮不记录」时无法使用语音输入');
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    fireEvent.keyDown(mic(), { key: ' ' });
    fireEvent.click(mic());
    expect(action).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    toggle();
    expect(mic().getAttribute('aria-disabled')).toBeNull();
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    expect(action.mock.calls).toEqual([['talk', 'start']]);
  });

  it('turning 此轮不记录 on during a hold ends the hold', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    fireEvent.click(screen.getByRole('button', { name: '附加' }));
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '此轮不记录' }));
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
