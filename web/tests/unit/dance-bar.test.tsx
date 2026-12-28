import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { ActionProgress } from '../../src/bridge';
import type { DanceBarState } from '../../src/bridge/overlays';
import { DanceRoot } from '../../src/surfaces/desktop/DanceRoot';
import { stubMatchMedia } from './mediaStub';

// The dance's bar on the desktop, and the level's slider it opens.

stubMatchMedia();
const STATE: DanceBarState = { id: 'mmd_a', title: '甲', previous: false, next: true, volume: 0.8, near: false };
let push: (s: Partial<DanceBarState>) => Promise<void>, plays: (paused: boolean) => Promise<void>, setVolume: ReturnType<typeof vi.fn>;
/** How far the key stands under the top of its page. */
let top = 180;
beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(300, top, 26, 26));
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let onState = (_: DanceBarState) => {};
  const progress = new Set<(p: ActionProgress | null) => void>();
  vi.spyOn(bridge.dance, 'onState').mockImplementation((cb) => ((onState = cb), () => {}));
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => (progress.add(cb), () => void progress.delete(cb)));
  setVolume = vi.spyOn(bridge.dance, 'setVolume').mockResolvedValue(undefined as never) as never;
  push = (s) => act(async () => onState({ ...STATE, ...s }));
  plays = (paused) => act(async () => progress.forEach((cb) => cb({ id: 'mmd_a', tS: 3, durationS: 60, paused })));
  render(<DanceRoot />);
  await push({});
  await plays(false);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  top = 180;
});
const run = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
const on = () => screen.getByRole('region', { name: '舞蹈播放条', hidden: true }).hasAttribute('data-on');
const key = () => screen.getByRole('button', { name: /^舞蹈音量/, hidden: true });
const slider = () => screen.queryByRole<HTMLInputElement>('slider', { name: '舞蹈音量' });

it('shows as a dance begins, near the pointer and while paused, and hides otherwise', async () => {
  expect(on()).toBe(true);
  await run(3100);
  expect(on()).toBe(false);
  await push({ near: true });
  expect(on()).toBe(true);
  await push({});
  expect(on()).toBe(false);
  await plays(true);
  expect(on()).toBe(true);
});

it('stays while a control of it is held or the slider is open, which closes a moment after the pointer left it or at a press elsewhere', async () => {
  await push({ near: true });
  await run(3100);
  fireEvent.pointerDown(screen.getByRole('slider', { name: '播放进度' }), { button: 1 });
  await push({});
  expect(on()).toBe(true);
  await act(async () => void fireEvent.pointerUp(window));
  expect(on()).toBe(false);

  await push({ near: true });
  for (const close of [
    async () => { fireEvent.pointerLeave(key().parentElement!); expect(slider()).not.toBeNull(); await run(1000); },
    async () => void fireEvent.pointerDown(document.body),
    async () => void fireEvent.keyDown(document.body, { key: 'Escape' }),
    async () => void fireEvent.click(key()),
  ]) {
    await act(async () => void fireEvent.click(key()));
    await push({});
    expect([on(), key().getAttribute('aria-expanded'), document.activeElement]).toEqual([true, 'true', slider()]);
    await act(close);
    expect([on(), slider()]).toEqual([false, null]);
    await push({ near: true });
  }
});

it('takes no click while it is hidden, also under reduced motion, where no transition tells of it', async () => {
  // As DanceRoot.module.css hides it.
  document.head.innerHTML = '<style>section:not([data-on]) { visibility: hidden }</style>';
  const regions = vi.spyOn(window.agenticComplex!.window, 'setInteractiveRegions');
  await run(3100);
  expect(regions.mock.calls.at(-1)?.[0]).toEqual([]);
  await push({ near: true });
  expect(regions.mock.calls.at(-1)?.[0]).toHaveLength(1);
  document.head.innerHTML = '';
});

it('keeps the slider open when a drag that left it comes back before it ends', async () => {
  await act(async () => void fireEvent.click(key()));
  const level = key().parentElement!;
  const drag = async (...ends: (() => unknown)[]) => {
    for (const end of ends) await act(async () => void end());
    await run(1000);
  };
  const out = () => fireEvent.pointerLeave(level, { buttons: 1 }), up = () => fireEvent.pointerUp(window);
  await drag(out, () => fireEvent.pointerEnter(level), up);
  expect(slider()).not.toBeNull();
  await drag(out, up);
  expect(slider()).toBeNull();
});

it('moves the level by the arrow keys and says when it is off; near the top of the page the slider opens downward', async () => {
  await push({ near: true });
  await act(async () => void fireEvent.click(key()));
  expect([slider()!.getAttribute('aria-orientation'), slider()!.closest('[data-side]')!.getAttribute('data-side')]).toEqual(['vertical', 'above']);
  await act(async () => void fireEvent.keyDown(slider()!, { key: 'ArrowUp' }));
  expect(setVolume).toHaveBeenLastCalledWith(0.81);
  await act(async () => void fireEvent.keyDown(slider()!, { key: 'Home' }));
  expect(setVolume).toHaveBeenLastCalledWith(0);
  await push({ near: true, volume: 0 });
  expect([key().getAttribute('aria-label'), key().getAttribute('data-icon')]).toEqual(['舞蹈音量：已静音', 'muted']);
  await act(async () => void fireEvent.click(key()));
  top = 20;
  await act(async () => void fireEvent.click(key()));
  expect(slider()!.closest('[data-side]')!.getAttribute('data-side')).toBe('below');
});
