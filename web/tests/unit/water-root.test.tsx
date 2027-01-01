import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WaterState } from '../../src/bridge/overlays';
import { WaterRoot } from '../../src/surfaces/desktop/WaterRoot';
import { WaterScene } from '../../src/surfaces/desktop/water/scene';
import { stubMatchMedia } from './mediaStub';

// 射流无人机's page: what the pointer and the keys do to the drone, and what the shell is told. The drawing itself needs a graphics card.

vi.mock('../../src/surfaces/desktop/water/sound', () => ({ WaterSound: class { play() {} spraying() {} landing() {} stop() {} } }));
stubMatchMedia();
const STATE: WaterState = { her: { x: 700, y: 300, width: 200, height: 500 }, landing: false };
const scene = { aim: { x: 0, y: 0 }, pressing: false, answered: vi.fn(), leave: vi.fn(), stop: vi.fn() };
let push: (s: Partial<WaterState>) => Promise<void>, reaching: Parameters<typeof WaterScene.open>[3], left: () => void, lose: Parameters<typeof WaterScene.open>[4];
let spray: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  Object.assign(scene, { pressing: false, answered: vi.fn(), leave: vi.fn(() => new Promise<void>((done) => (left = done))) });
  HTMLElement.prototype.setPointerCapture = () => {};
  vi.spyOn(WaterScene, 'open').mockImplementation(async (_canvas, aim, _height, told, lost) => {
    reaching = told;
    lose = lost;
    scene.aim = aim;
    return scene as unknown as WaterScene;
  });
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let onState = (_: WaterState) => {};
  vi.spyOn(bridge.water, 'onState').mockImplementation((cb) => ((onState = cb), () => {}));
  spray = vi.spyOn(bridge.water, 'spray').mockResolvedValue(undefined) as never;
  close = vi.spyOn(bridge.water, 'close').mockResolvedValue(undefined) as never;
  push = (s) => act(async () => onState({ ...STATE, ...s }));
  render(<WaterRoot />);
  await push({});
  await pointer('pointerMove', 500, 400);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});
const field = () => screen.getByRole('application', { name: '射流无人机' });
/** jsdom's pointer events carry no place. */
const pointer = (type: 'pointerMove' | 'pointerDown' | 'pointerUp', x: number, y: number, button = 0, buttons = type === 'pointerUp' ? 0 : 1) => act(async () => {
  const e = createEvent[type](field(), { button });
  for (const [k, v] of Object.entries({ clientX: x, clientY: y, button, buttons, pointerId: 1 })) Object.defineProperty(e, k, { value: v });
  fireEvent(field(), e);
});

it('sprays while the left button is down, wherever it is let go', async () => {
  await pointer('pointerDown', 510, 410, 2);
  expect(scene.pressing).toBe(false);
  await pointer('pointerDown', 510, 410);
  expect([scene.pressing, scene.aim]).toEqual([true, { x: 510, y: 410 }]);
  await pointer('pointerUp', 510, 410);
  expect(scene.pressing).toBe(false);
  await pointer('pointerDown', 510, 410);
  fireEvent.blur(window);
  expect(scene.pressing).toBe(false);
  await pointer('pointerDown', 510, 410);
  fireEvent.lostPointerCapture(field());
  expect(scene.pressing).toBe(false);
});

it('stops with the left button while another is still down', async () => {
  await pointer('pointerDown', 510, 410);
  // A button that is not the last one down comes as a move.
  await pointer('pointerMove', 510, 410, 1, 5);
  expect(scene.pressing).toBe(true);
  await pointer('pointerMove', 510, 410, 0, 4);
  expect(scene.pressing).toBe(false);
});

it('tells the shell of the water where it is, once a place, and of its end', () => {
  for (const at of [{ x: 510, y: 410 }, { x: 510, y: 410 }, { x: 520, y: 410 }, null, null]) reaching(at, 'left');
  expect(spray.mock.calls).toEqual([[{ x: 510, y: 410, from: 'left' }], [{ x: 520, y: 410, from: 'left' }], [null]]);
});

it('tells the shell again at the next frame what it did not take', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  reaching({ x: 510, y: 410 }, 'left');
  spray.mockRejectedValueOnce(new Error('gone'));
  await act(async () => reaching(null, 'left'));
  await act(async () => reaching(null, 'left'));
  await act(async () => reaching(null, 'left'));
  expect(spray.mock.calls.slice(1)).toEqual([[null], [null]]);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('shows nothing but the way out', () => {
  expect([...document.querySelectorAll('section')].map((e) => [e.textContent, e.querySelectorAll('button').length])).toEqual([['', 1]]);
});

it('tells the drone of each place whether the water meets her there, by what the shell said once it took that place', async () => {
  const at = { x: 510, y: 410 }, next = { x: 900, y: 410 };
  await act(async () => reaching(at, 'left'));
  await push({ landing: true });
  expect(scene.answered.mock.lastCall).toEqual([at, true]);
  let take = () => {};
  spray.mockImplementationOnce(() => new Promise<void>((done) => (take = done)));
  scene.answered.mockClear();
  await act(async () => reaching(next, 'left'));
  await push({ landing: false });
  // The shell's word is about `next` already, and its answer is still on the way.
  expect(scene.answered).not.toHaveBeenCalled();
  await act(async () => take());
  expect(scene.answered.mock.calls).toEqual([[next, false]]);
});

it('closes when the graphics are lost', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await act(async () => lose('no graphics'));
  expect(close).toHaveBeenCalledTimes(1);
});

it('Esc has the drone leave with the clicks let through at once, and the page closes when it is gone', async () => {
  await pointer('pointerDown', 510, 410);
  await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
  expect([scene.pressing, document.querySelector('[data-region]'), close.mock.calls.length]).toEqual([false, null, 0]);
  await act(async () => void fireEvent.keyDown(window, { key: 'Escape' }));
  expect(scene.leave).toHaveBeenCalledTimes(1);
  await act(async () => left());
  expect(close).toHaveBeenCalledTimes(1);
});

it('sprays with a button that went down while the drone still loaded', async () => {
  cleanup();
  let loaded = () => {};
  vi.mocked(WaterScene.open).mockImplementation(() => new Promise((done) => (loaded = () => done(scene as unknown as WaterScene))));
  scene.pressing = false;
  render(<WaterRoot />);
  await push({});
  await pointer('pointerDown', 510, 410);
  expect(scene.pressing).toBe(false);
  await act(async () => loaded());
  expect(scene.pressing).toBe(true);
});

it('takes its water back when the page goes while it lands', () => {
  reaching({ x: 510, y: 410 }, 'left');
  cleanup();
  expect(spray.mock.calls).toEqual([[{ x: 510, y: 410, from: 'left' }], [null]]);
});

it('puts the drone away with the right button over the way out too', async () => {
  await act(async () => void fireEvent.contextMenu(screen.getByRole('button')));
  expect(scene.leave).toHaveBeenCalledTimes(1);
});

it('shows its sight only while the pointer aims', async () => {
  const sight = () => document.querySelector('img')!.style.visibility;
  expect(sight()).toBe('visible');
  await act(async () => void fireEvent.pointerLeave(field()));
  expect(sight()).toBe('hidden');
});
