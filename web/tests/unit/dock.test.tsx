import { act as flush, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { DesktopState } from '../../src/bridge/protocol';
import { DockRoot } from '../../src/surfaces/desktop/DockRoot';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

const STATE: DesktopState = {
  freeRoam: false, quiet: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  hidden: false, gpuLoad: null, tts: 'ready', character: { id: 'voice_a', name: '示例甲' }, characters: [], hotkeys: {},
  pips: { voice: 'on' },
  plugins: ['light_ai', 'screen_reading'],
};
const TALK = '说话', LOOK = '看屏幕';

/** The buttons with every row 200 × 40 at the page's top left; `talking` is the shell's word that 说话 records. */
async function mount(state: Partial<DesktopState> = {}, presence: unknown = {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/dock?still=1';
  let push: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), queueMicrotask(() => cb({ ...STATE, ...state })), () => {}));
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (queueMicrotask(() => cb(presence)), () => {}));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 40 }));
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  const notice = vi.spyOn(bridge.desktop, 'notice');
  render(<DockRoot />);
  await flush(async () => {});
  return { action, openMain, notice,
    push: (more: Partial<DesktopState>) => flush(async () => push({ ...STATE, ...more })),
    talking: (on: boolean) => flush(async () => push({ ...STATE, dock: { ...STATE.dock!, talking: on } })) };
}

const row = (name: string | RegExp) => screen.getByRole('button', { name });
const live = () => row(/^录音中/);
const fire = (type: 'pointerDown' | 'pointerUp' | 'pointerCancel' | 'click', el: HTMLElement, clientY = 20) =>
  flush(async () => fireEvent[type](el, { button: 0, pointerId: 1, clientX: 20, clientY }));

describe('her hover buttons', () => {
  it.each([['split', 'right'], ['right', 'split']] as const)('a held 说话 stays the same button when the column moves from %s to %s', async (from, to) => {
    const dock = (side: 'split' | 'right') => ({ dock: { ...STATE.dock!, side, talking: true } });
    const { push } = await mount(dock(from));
    const held = live();
    await push(dock(to));
    expect(live()).toBe(held);
  });

  it('flanking her, both columns stay up until the longer one has left', async () => {
    const dock = (open: boolean) => ({ dock: { ...STATE.dock!, side: 'split' as const, open } });
    const { push } = await mount(dock(true));
    vi.useFakeTimers();
    await push(dock(false));
    await flush(async () => void vi.advanceTimersByTime(170));
    const during = screen.queryAllByRole('button').length;
    await flush(async () => void vi.advanceTimersByTime(40));
    vi.useRealTimers();
    expect([during, screen.queryAllByRole('button').length]).toEqual([3, 0]);
  });

  it('让角色看屏幕 looks once for a press released on it, and not for one released off it', async () => {
    const { action } = await mount();
    for (const y of [90, 20]) {
      await fire('pointerDown', row(LOOK));
      await fire('pointerUp', row(LOOK), y);
      await fire('click', row(LOOK));
    }
    expect(action.mock.calls.map(([name]) => name)).toEqual(['look']);
  });

  it.each([
    ['its release', 'pointerUp', 20, 'up'],
    ['a press cut off', 'pointerCancel', 20, 'end'],
    ['a release off its row', 'pointerUp', 90, 'end'],
  ] as const)('说话 tells the shell its press and %s, once', async (_, end, y, told) => {
    const { action, talking } = await mount();
    await fire('pointerDown', row(TALK));
    await talking(true);
    await fire(end, live(), y);
    if (end === 'pointerUp') await fire('click', live());
    expect(action.mock.calls).toEqual([['talk', 'down'], ['talk', told]]);
  });

  it.each([
    ['the microphone denied', { pips: { ...STATE.pips, voice: 'denied' as const } }, {}, TALK, /item=microphone/],
    ['屏幕识读 off', { plugins: ['light_ai' as const] }, {}, LOOK, /item=plugins\.screen_reading/],
    ['agentd away', {}, { offline: true }, TALK, null],
    ['agentd away', {}, { offline: true }, LOOK, null],
  ])('with %s nothing is recorded or read, and a click opens the setting that allows it', async (_, state, presence, name, setting) => {
    const { action, openMain } = await mount(state, presence);
    await fire('pointerDown', row(name));
    await fire('click', row(name));
    expect(action).not.toHaveBeenCalled();
    if (setting) expect(openMain.mock.calls[0]![0]).toMatch(setting);
    else expect(openMain).not.toHaveBeenCalled();
  });

  it('a recording the system ended does not stay on screen as running', async () => {
    const { talking } = await mount();
    await talking(true);
    expect(live()).toBeTruthy();
    await talking(false);
    expect(row(TALK)).toBeTruthy();
  });

  it('a recording the shell refused does not stay on screen as running, and she says why', async () => {
    const { action, notice } = await mount();
    action.mockRejectedValueOnce({ code: 'plugin_off' });
    await fire('click', row(TALK));
    expect(row(TALK)).toBeTruthy();
    expect(notice).toHaveBeenCalledWith('操作未完成：所需功能已关闭，请在「功能」开启后重试');
  });
});
