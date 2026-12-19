import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopState } from '../../src/bridge/protocol';
import { navRoute } from '../../src/shell/nav';
import { DockRoot, dockItems, TAP_MS } from '../../src/surfaces/desktop/DockRoot';
import { stubMatchMedia } from './mediaStub';

// Her hover buttons (`#/dock`): the rows with the user's hot keys, 说话 held or tapped, a pick through desktop.action.

const media = stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  hidden: false, clickThroughAll: false, freeRoam: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [],
  hotkeys: { hk_quick: '⌃Space', hk_ptt: '右 ⌥', hk_look: '⌃⌥L', hk_hide: '⌃⌥H' },
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  computerUseActive: false, plugins: ['light_ai', 'screen_reading'],
};

function mount(state: DesktopState = STATE, still = true) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still });
  window.agenticComplex = bridge;
  window.location.hash = still ? '#/dock?still=1' : '#/dock';
  let push: ((s: DesktopState) => void) | null = null;
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), queueMicrotask(() => cb(state)), () => {}));
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  render(<DockRoot />);
  return { action, openMain, state: (s: DesktopState) => flush(async () => push?.(s)) };
}

const group = () => screen.getByRole('group', { name: '快捷操作栏' });
const row = (name: RegExp) => within(group()).getByRole('button', { name });

describe('her hover buttons', () => {
  it('show 快速输入, 说话 and 给角色看 without their keys while native has them open, and nothing while closed', async () => {
    const d = mount();
    await flush(async () => {});
    expect(within(group()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['对角色说点什么', '按住说话', '让角色看屏幕']);
    expect(group().textContent).not.toContain('⌃Space');
    expect(group().querySelector('kbd')).toBeNull();
    expect(document.querySelector('[data-surface-root="dock"] [data-region]')).not.toBeNull();
    await d.state({ ...STATE, dock: { open: false, side: 'right', compact: false } });
    expect(screen.queryByRole('group', { name: '快捷操作栏' })).toBeNull();
    expect(document.querySelector('[data-surface-root="dock"] [data-region]')).toBeNull();
  });

  it('closed, the rows leave bottom first and the column goes once they have', async () => {
    const d = mount(STATE, false);
    await flush(async () => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await d.state({ ...STATE, dock: { open: false, side: 'right', compact: false } });
    expect(document.querySelector('[data-stub="OptionStack"]')?.hasAttribute('data-leaving')).toBe(true);
    expect(within(group()).getAllByRole('button').map((b) => (b as HTMLElement).style.getPropertyValue('--o'))).toEqual(['2', '1', '0']);
    await flush(async () => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('group', { name: '快捷操作栏' })).not.toBeNull();
    await flush(async () => vi.advanceTimersByTime(1000));
    expect(screen.queryByRole('group', { name: '快捷操作栏' })).toBeNull();
    expect(document.querySelector('[data-surface-root="dock"] [data-region]')).toBeNull();
  });

  it('reopened while leaving, the rows come back and stay', async () => {
    const d = mount(STATE, false);
    await flush(async () => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await d.state({ ...STATE, dock: { open: false, side: 'right', compact: false } });
    await d.state(STATE);
    await flush(async () => vi.advanceTimersByTime(1000));
    expect(document.querySelector('[data-stub="OptionStack"]')?.hasAttribute('data-leaving')).toBe(false);
  });

  it('with reduced motion, closed goes at once', async () => {
    media.set('(prefers-reduced-motion: reduce)', true);
    try {
      const d = mount(STATE, false);
      await flush(async () => {});
      await d.state({ ...STATE, dock: { open: false, side: 'right', compact: false } });
      expect(screen.queryByRole('group', { name: '快捷操作栏' })).toBeNull();
    } finally {
      media.set('(prefers-reduced-motion: reduce)', false);
    }
  });

  const columns = () => [...document.querySelectorAll('[data-surface-root="dock"] [data-region]')].map((c) => ({
    col: c.getAttribute('data-col'),
    side: c.querySelector('[data-stub="OptionStack"]')?.getAttribute('data-side'),
    rows: [...c.querySelectorAll('button')].map((b) => b.getAttribute('aria-label')),
    note: c.textContent?.includes('免打扰至') ?? false,
  }));

  it('split, flank her: 快速输入 and 语音输入 on her left with their caps toward her, the others and the quiet note on her right', async () => {
    mount({ ...STATE, quietUntil: Date.now() + 60 * 60_000, dock: { open: true, side: 'split', compact: false } });
    await flush(async () => {});
    expect(columns()).toEqual([
      { col: 'left', side: 'left', rows: ['对角色说点什么', '按住说话'], note: false },
      { col: 'right', side: 'right', rows: ['让角色看屏幕'], note: true },
    ]);
    // Only the columns take clicks: the panel's middle, over her, is no region.
    expect(document.querySelector('[data-surface-root="dock"] [role="group"]')?.hasAttribute('data-region')).toBe(false);
    expect(within(group()).getAllByRole('button')).toHaveLength(3);
  });

  it('beside her on one side, all three rows in one column', async () => {
    mount({ ...STATE, dock: { open: true, side: 'left', compact: false } });
    await flush(async () => {});
    expect(columns()).toEqual([{ col: 'left', side: 'left', rows: ['对角色说点什么', '按住说话', '让角色看屏幕'], note: false }]);
  });

  it('split and recording, only 语音输入 stays, in its own column', async () => {
    mount({ ...STATE, dock: { open: true, side: 'split', compact: false } });
    await flush(async () => {});
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    expect(columns()).toEqual([{ col: 'left', side: 'left', rows: ['录音中…松开发送'], note: false }]);
    expect(row(/^录音中/).hasAttribute('data-live')).toBe(true);
  });

  it('快速输入 and 给角色看 go through desktop.action; 隐藏 is not among them', async () => {
    const d = mount();
    await flush(async () => {});
    for (const name of [/^对角色说点什么$/, /^让角色看屏幕$/]) await flush(async () => fireEvent.click(row(name)));
    expect(d.action.mock.calls).toEqual([['quickInput', undefined], ['look', undefined]]);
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

  it('说话 tapped where it was pressed records until the next click, though the row moved up when the others went', async () => {
    const d = mount();
    await flush(async () => {});
    // Each row is 40 px tall at its place in the column.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const i = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
      return DOMRect.fromRect({ x: 0, y: i * 40, width: 200, height: 40 });
    });
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1, clientX: 20, clientY: 60 }));
    expect(row(/^录音中/).getBoundingClientRect().top).toBe(0);
    now.mockReturnValue(1000 + TAP_MS - 50);
    await flush(async () => fireEvent.pointerUp(row(/^录音中/), { button: 0, pointerId: 1, clientX: 20, clientY: 60 }));
    await flush(async () => fireEvent.click(row(/^录音中/)));
    expect(row(/^录音中/).getAttribute('aria-label')).toBe('录音中…再次点击发送');
    expect(d.action.mock.calls).toEqual([['talk', 'start']]);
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

  it('说话 cancelled before a tap would count stops recording, and the next Enter on it starts afresh', async () => {
    const d = mount();
    await flush(async () => {});
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
    await flush(async () => fireEvent.pointerDown(row(/^按住说话$/), { button: 0, pointerId: 1 }));
    now.mockReturnValue(1000 + TAP_MS - 50);
    await flush(async () => fireEvent.pointerCancel(row(/^录音中/), { pointerId: 1 }));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    await flush(async () => fireEvent.click(row(/^按住说话$/)));
    expect(d.action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop'], ['talk', 'start']]);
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

  it('a press on 快速输入 records nothing; its click picks it', async () => {
    const d = mount();
    await flush(async () => {});
    await flush(async () => fireEvent.pointerDown(row(/^对角色说点什么$/), { button: 0, pointerId: 1 }));
    await flush(async () => fireEvent.pointerUp(row(/^对角色说点什么$/), { button: 0, pointerId: 1 }));
    await flush(async () => fireEvent.click(row(/^对角色说点什么$/)));
    expect(d.action.mock.calls).toEqual([['quickInput', undefined]]);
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
    expect(row(/^按住说话$/).getAttribute('title')).toBe('后台服务未运行');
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

  it('clicking disabled 屏幕识读 opens 隐私设置 to its toggle, while voice off opens nothing', async () => {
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
