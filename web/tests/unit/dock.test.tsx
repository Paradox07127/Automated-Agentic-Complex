import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState } from '../../src/bridge/protocol';
import { navRoute } from '../../src/shell/nav';
import { DockRoot, dockItems, TAP_MS } from '../../src/surfaces/desktop/DockRoot';
import { stubMatchMedia } from './mediaStub';

// Her hover buttons (`#/dock`): the rows with the user's hot keys, 说话 held or tapped, a pick through desktop.action.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false, freeRoam: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [],
  hotkeys: { hk_quick: '⌃Space', hk_ptt: '右 ⌥', hk_look: '⌃⌥L', hk_hide: '⌃⌥H' },
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  plugins: ['light_ai', 'screen_reading'],
};

function mount(state: DesktopState = STATE, still = true) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still });
  window.agenticComplex = bridge;
  window.location.hash = still ? '#/dock?still=1' : '#/dock';
  let push: ((s: DesktopState) => void) | null = null;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), queueMicrotask(() => cb(state)), () => {}));
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  let renders = 0;
  render(
    <Profiler id="dock" onRender={() => void (renders += 1)}>
      <DockRoot />
    </Profiler>,
  );
  return { action, openMain, renders: () => renders, state: (s: DesktopState) => flush(async () => push?.(s)) };
}

const group = () => screen.getByRole('group', { name: '快捷操作栏' });
const row = (name: RegExp) => within(group()).getByRole('button', { name });

describe('her hover buttons', () => {
  it('reopened while leaving, the rows come back and stay', async () => {
    const d = mount(STATE, false);
    await flush(async () => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await d.state({ ...STATE, dock: { open: false, side: 'right', compact: false } });
    await d.state(STATE);
    await flush(async () => vi.advanceTimersByTime(1000));
    expect(document.querySelector('[data-stub="OptionStack"]')?.hasAttribute('data-leaving')).toBe(false);
  });

  it('a press released off its row picks nothing; released on it, it picks', async () => {
    const d = mount();
    await flush(async () => {});
    const look = row(/^让角色看屏幕$/);
    vi.spyOn(look, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 40 }));
    const press = async (upY: number) => {
      await flush(async () => fireEvent.pointerDown(look, { button: 0, pointerId: 1, clientX: 20, clientY: 20 }));
      // The row holds the pointer, so its release and the click land on it wherever the pointer is.
      await flush(async () => fireEvent.pointerUp(look, { button: 0, pointerId: 1, clientX: 20, clientY: upY }));
      await flush(async () => fireEvent.click(look));
    };
    await press(90);
    expect(d.action).not.toHaveBeenCalled();
    await press(20);
    expect(d.action.mock.calls).toEqual([['look', undefined]]);
  });

  it('does not submit an ordinary recording when the destination changes and releases a refused panel press', async () => {
    const live: NonNullable<DesktopState['live']> = {
      on: true, scope: 'window', phase: 'sharing', receiving: true, fps: 30, video: false, pending: 0, ended: null, voice: false,
    };
    const d = mount({ ...STATE, live });
    await flush(async () => {});
    await flush(async () => fireEvent.click(row(/^对话语音$/)));
    const shared = { ...live, voice: true };
    await d.state({ ...STATE, live: shared, dock: { ...STATE.dock!, talking: true } });
    expect(d.action.mock.calls).toEqual([['talk', 'start']]);
    await flush(async () => fireEvent.click(row(/^录音中/)));
    await d.state({ ...STATE, live: shared });
    await flush(async () => fireEvent.click(row(/^协作语音$/)));
    expect(row(/^听写中.*预览/)).toBeTruthy();
    await d.state({ ...STATE, live: shared, dock: { ...STATE.dock!, talking: true } });
    await d.state({ ...STATE, live: shared });
    await flush(async () => fireEvent.click(row(/^协作栏$/)));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop'], ['talk', 'start'], ['collaborate', 'focus']]);
  });

  it('说话 held records until the release; the row says so and the others go', async () => {
    const d = mount();
    await flush(async () => {});
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    expect(d.action.mock.calls).toEqual([['talk', 'start']]);
    expect(within(group()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['录音中…松开发送']);
    now.mockReturnValue(1000 + TAP_MS + 300);
    await flush(async () => fireEvent.pointerUp(row(/^录音中/), { button: 0, pointerId: 1 }));
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  });

  it('说话 tapped records until the next click', async () => {
    const d = mount();
    await flush(async () => {});
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    now.mockReturnValue(1000 + TAP_MS - 50);
    await flush(async () => fireEvent.pointerUp(row(/^录音中/), { button: 0, pointerId: 1 }));
    await flush(async () => fireEvent.click(row(/^录音中/)));
    expect(row(/^录音中/).getAttribute('aria-label')).toBe('录音中…再次点击发送');
    expect(d.action.mock.calls).toEqual([['talk', 'start']]);
    await flush(async () => fireEvent.pointerDown(row(/^录音中/), { button: 0, pointerId: 1 }));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
  });

  it('说话 held ends when the press is cancelled, as at its release', async () => {
    const d = mount();
    await flush(async () => {});
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    now.mockReturnValue(1000 + TAP_MS + 300);
    await flush(async () => fireEvent.pointerCancel(row(/^录音中/), { pointerId: 1 }));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    expect(within(group()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['对角色说点什么', '按住说话', '让角色看屏幕']);
  });

  it('说话 released off its row soon after the press stops recording, and the next Enter on it starts afresh', async () => {
    const d = mount();
    await flush(async () => {});
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 40 }));
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1, clientX: 20, clientY: 20 }));
    now.mockReturnValue(1000 + TAP_MS - 50);
    await flush(async () => fireEvent.pointerUp(row(/^录音中/), { button: 0, pointerId: 1, clientX: 20, clientY: 90 }));
    await flush(async () => fireEvent.click(row(/^(录音中|按住说话)/)));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    expect(within(group()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['对角色说点什么', '按住说话', '让角色看屏幕']);
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop'], ['talk', 'start']]);
  });

  it('without agentd 快速输入, 说话 and 给角色看 are greyed with the reason, and a greyed 说话 records nothing', async () => {
    const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = bridge;
    vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => (queueMicrotask(() => cb(STATE)), () => {}));
    vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (queueMicrotask(() => cb({ offline: true })), () => {}));
    const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
    render(<DockRoot />);
    await flush(async () => {});
    for (const name of [/^对角色说点什么$/, /^按住说话$/, /^让角色看屏幕$/]) expect(row(name).getAttribute('aria-disabled')).toBe('true');
    expect(row(/^按住说话$/).getAttribute('title')).toBe('未接入：后台服务未运行。请稍候再试；一直不恢复请退出并重新打开 Agentic Complex');
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    expect(action).not.toHaveBeenCalled();
  });

  it('without the microphone 说话 is greyed, records nothing, and a click opens 设置 at the microphone permission', async () => {
    const d = mount({ ...STATE, pips: { ...STATE.pips, voice: 'denied' } });
    await flush(async () => {});
    expect(row(/^按住说话$/).getAttribute('aria-disabled')).toBe('true');
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(d.action).not.toHaveBeenCalled();
    expect(d.openMain.mock.calls).toEqual([[navRoute({ page: 'settings', group: 'privacy', item: 'microphone' })]]);
  });

  it('screen reading stays unavailable until explicitly enabled, with a link to its switch', async () => {
    expect(dockItems(null, null, null).find((i) => i.id === 'look')?.off).toMatch(/^已关闭/);
    const d = mount({ ...STATE, plugins: ['light_ai'], pips: { ...STATE.pips, voice: 'off' } });
    await flush(async () => {});
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(d.action).not.toHaveBeenCalled();
    expect(d.openMain).not.toHaveBeenCalled();
    await flush(async () => fireEvent.click(row(/^让角色看屏幕$/)));
    expect(d.action).not.toHaveBeenCalled();
    expect(d.openMain).toHaveBeenCalledWith(expect.stringContaining('/features?'));
    expect(d.openMain.mock.calls[0]![0]).toContain('item=plugins.screen_reading');
  });

  it('屏幕识读 stays enabled when continuous observation is paused', async () => {
    const items = dockItems(STATE, { observation: { paused: true } }, null);
    expect(items.find((i) => i.id === 'look')?.off).toBeUndefined();
    const d = mount(STATE);
    await flush(async () => {});
    expect(row(/^让角色看屏幕$/).getAttribute('aria-disabled')).toBeNull();
    await flush(async () => fireEvent.click(row(/^让角色看屏幕$/)));
    expect(d.action).toHaveBeenCalledWith('look', undefined);
  });

  it('resets recording and notifies when a dock action fails', async () => {
    const d = mount();
    await flush(async () => {});
    const notice = vi.spyOn(window.agenticComplex!.desktop, 'notice');
    d.action.mockRejectedValueOnce({ code: 'plugin_off' });
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(within(group()).getByRole('button', { name: '按住说话' })).toBeTruthy();
    expect(notice).toHaveBeenCalledWith('操作未完成：所需功能已关闭，请在「功能」开启后重试');
  });
});

// Native pushes the whole desktop state at each clause of her voice.
describe('a desktop state push that changes nothing the buttons draw', () => {
  it('does not render them again; a change to the buttons does', async () => {
    const d = mount();
    await flush(async () => {});
    const before = d.renders();
    await d.state({ ...STATE, playback: { u1: 'playing' }, unread: { count: 1, text: '你好。' } });
    await d.state({ ...STATE, playback: { u1: 'ended' }, unread: { count: 1, text: '你好。' } });
    expect(d.renders()).toBe(before);
    await d.state({ ...STATE, dock: { ...STATE.dock, side: 'left' } });
    expect(d.renders()).toBeGreaterThan(before);
    expect(document.querySelector('[data-surface-root="dock"]')?.getAttribute('data-side')).toBe('left');
  });
});
