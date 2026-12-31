import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { WaterState } from '../../src/bridge/overlays';
import { WaterRoot } from '../../src/surfaces/desktop/WaterRoot';
import { WaterScene } from '../../src/surfaces/desktop/water/scene';
import { stubMatchMedia } from './mediaStub';

// 滋水's page: what the pointer and the keys do to the drone, and what the shell is told. The drawing itself needs a graphics card.

vi.mock('../../src/surfaces/desktop/water/sound', () => ({ WaterSound: class { play() {} spraying() {} landing() {} stop() {} } }));
stubMatchMedia();
const STATE: WaterState = { her: { x: 700, y: 300, width: 200, height: 500 }, wet: 0, landing: false };
const scene = { aim: { x: 0, y: 0 }, landing: false, pressing: false, leave: vi.fn(), stop: vi.fn() };
let push: (s: Partial<WaterState>) => Promise<void>, reaching: Parameters<typeof WaterScene.open>[3], left: () => void;
let spray: ReturnType<typeof vi.fn>, close: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  Object.assign(scene, { landing: false, pressing: false, leave: vi.fn(() => new Promise<void>((done) => (left = done))) });
  HTMLElement.prototype.setPointerCapture = () => {};
  vi.spyOn(WaterScene, 'open').mockImplementation(async (_canvas, aim, _height, told) => {
    reaching = told;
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
const field = () => screen.getByRole('application', { name: '滋水' });
/** jsdom's pointer events carry no place. */
const pointer = (type: 'pointerMove' | 'pointerDown' | 'pointerUp', x: number, y: number, button = 0) => act(async () => {
  const e = createEvent[type](field(), { button });
  for (const [k, v] of Object.entries({ clientX: x, clientY: y, button, pointerId: 1 })) Object.defineProperty(e, k, { value: v });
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
});

it('tells the shell of the water where it is, once a place, and of its end', () => {
  for (const at of [{ x: 510.2, y: 410 }, { x: 510.4, y: 410 }, { x: 520, y: 410 }, null, null]) reaching(at, 'left');
  expect(spray.mock.calls).toEqual([[{ x: 510, y: 410, from: 'left' }], [{ x: 520, y: 410, from: 'left' }], [null]]);
});

it('tells how to spray until she is wet, then how wet she is', async () => {
  expect(screen.getByText('按住左键喷水')).toBeTruthy();
  await pointer('pointerDown', 510, 410);
  await push({ wet: 0.42, landing: true });
  expect(scene.landing).toBe(true);
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('42');
  expect(screen.queryByText('按住左键喷水')).toBeNull();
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
