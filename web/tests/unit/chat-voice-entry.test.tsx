// 对话's voice entries: the input bar's 语音输入 holds the push-to-talk key (desktop.action `talk`) while pressed, with the pointer
// or Space, and says why it is off; the header's 声线 opens her voice; 声线 says a voice service takes no voice pack.
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { VoicePane } from '../../src/pages/character/VoicePane';
import { ChatBar } from '../../src/pages/chat/ChatBar';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { navRoute } from '../../src/shell/nav';
import { setPlugins } from '../../src/shell/plugins';
import { switchRoute } from '../../src/shell/switches';
import { pluginsOn, pluginsReset } from './plugins';

const props: ComposerProps = {
  roleName: '示例甲',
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

  it('a Space hold ends once when the mic loses focus', async () => {
    const action = shell();
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBeNull());
    fireEvent.keyDown(mic(), { key: ' ' });
    fireEvent.focusOut(mic());
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    fireEvent.keyUp(document.body, { key: ' ' });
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

  it('on a shell with no voice input says so and does nothing', async () => {
    const action = shell('off');
    render(<Composer {...props} />);
    await waitFor(() => expect(mic().getAttribute('aria-disabled')).toBe('true'));
    expect(document.getElementById(mic().getAttribute('aria-describedby')!)?.textContent).toBe('未启用：当前设备不支持按住语音输入');
    fireEvent.pointerDown(mic(), { button: 0, pointerId: 1 });
    fireEvent.click(mic());
    expect(action).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });
});

describe('the chat header', () => {
  it('holds one 停止 while she speaks or works, and neither the run readout nor 声线', () => {
    const onStop = vi.fn();
    const { rerender } = render(<ChatBar tabs={null} onStop={onStop} />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '停止朗读' })).toBeNull();
    expect(screen.queryByRole('button', { name: '声线' })).toBeNull();
    expect(screen.queryByText(/执行中/)).toBeNull();
    rerender(<ChatBar tabs={null} />);
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });
});

describe('声线 without a voice for her', () => {
  function open(provider: string) {
    const base = createFakeBridge({
      surface: 'main',
      still: true,
      routes: [{ method: 'GET', path: '/characters/:character_id/voice', handler: () => ({ status: 200, body: { tuning: null, language: null, service: { profiles: [], reason: 'no_voice' }, gsv_api: null, openai_speech: null } }) }],
    });
    window.agenticComplex = base;
    const read = base.settings.read.bind(base.settings);
    vi.spyOn(base.settings, 'read').mockImplementation(async () => {
      const r = await read();
      return { ...r, saved: { ...r.saved, voiceProvider: provider } };
    });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <VoicePane character="si" toast={() => {}} />
      </QueryClientProvider>,
    );
  }

  it('says this voice service takes no voice pack, with no import, for a service other than the lip-sync one', async () => {
    open('gsv_cpp');
    expect(await screen.findByText('当前语音服务无需导入声线包')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /导入声线包/ })).toBeNull();
  });

  it('offers the import for the lip-sync service, without that line', async () => {
    open('gsv_remote');
    expect(await screen.findByRole('button', { name: /导入声线包/ })).toBeTruthy();
    expect(screen.queryByText('当前语音服务无需导入声线包')).toBeNull();
  });
});
