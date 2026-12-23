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
  hidden: false, freeRoam: false, quietUntil: null, dock: { open: true, side: 'right', compact: false },
  character: { id: 'voice_a', name: '示例甲' }, characters: [], screens: [], hotkeys: {},
  pips: { agentd: { state: 'running', pid: 1 }, avatar: { state: 'running', pid: 2 }, voice: 'on' },
  plugins: ['light_ai', 'screen_reading'],
};
const TALK = '按住说话', LOOK = '让角色看屏幕';

/** The buttons with every row 200 × 40 at the page's top left, and a clock that `at` sets. */
async function mount(state: Partial<DesktopState> = {}, presence: unknown = {}) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/dock?still=1';
  let push: (s: DesktopState) => void = () => {};
  vi.spyOn(bridge.desktop, 'onState').mockImplementation((cb) => ((push = cb), queueMicrotask(() => cb({ ...STATE, ...state })), () => {}));
  vi.spyOn(bridge.desktop, 'onPresence').mockImplementation((cb) => (queueMicrotask(() => cb(presence)), () => {}));
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 200, height: 40 }));
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const action = vi.spyOn(bridge.desktop, 'action').mockResolvedValue(undefined);
  const openMain = vi.spyOn(bridge.window, 'openMain').mockImplementation(() => {});
  const notice = vi.spyOn(bridge.desktop, 'notice');
  render(<DockRoot />);
  await flush(async () => {});
  return { action, openMain, notice, at: (ms: number) => now.mockReturnValue(1000 + ms),
    talking: (on: boolean) => flush(async () => push({ ...STATE, dock: { ...STATE.dock!, talking: on } })) };
}

const row = (name: string | RegExp) => screen.getByRole('button', { name });
const live = () => row(/^录音中/);
const fire = (type: 'pointerDown' | 'pointerUp' | 'pointerCancel' | 'click', el: HTMLElement, clientY = 20) =>
  flush(async () => fireEvent[type](el, { button: 0, pointerId: 1, clientX: 20, clientY }));

describe('her hover buttons', () => {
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
    ['held, at the release', 500, 'pointerUp', 20],
    ['held, when the press is cancelled', 500, 'pointerCancel', 20],
    ['released off its row soon after the press', 100, 'pointerUp', 90],
  ] as const)('说话 stops recording: %s', async (_, ms, end, y) => {
    const { action, at } = await mount();
    await fire('pointerDown', row(TALK));
    expect(action.mock.calls).toEqual([['talk', 'start']]);
    at(ms);
    await fire(end, live(), y);
    if (end === 'pointerUp') await fire('click', row(TALK));
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
    expect(row(TALK)).toBeTruthy();
  });

  it('说话 tapped records until the next click', async () => {
    const { action, at } = await mount();
    await fire('pointerDown', row(TALK));
    at(100);
    await fire('pointerUp', live());
    await fire('click', live());
    expect(action.mock.calls).toEqual([['talk', 'start']]);
    await fire('pointerDown', live());
    expect(action.mock.calls).toEqual([['talk', 'start'], ['talk', 'stop']]);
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
    await fire('click', row(TALK));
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
