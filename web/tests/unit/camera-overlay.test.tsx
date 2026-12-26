import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CameraOverlayState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { CameraRoot } from '../../src/surfaces/desktop/CameraRoot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const FULL: CameraOverlayState = { area: { x: 76, y: 351, width: 248, height: 448 }, value: { yaw: 12, pitch: -4, zoom: 1.6 }, editing: true, closeup: false, framing: 'full' };
const BUST: CameraOverlayState = { ...FULL, value: { yaw: 12, pitch: -4, distance: 1, fov: 35, head: 0.62, size: 1, rise: 0, cover: false }, framing: 'bust' };

function mount(state: CameraOverlayState) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(bridge.camera, 'onState').mockImplementation((cb) => {
    cb(state);
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<CameraRoot />);
  const spy = (name: 'act' | 'set' | 'drag' | 'endDrag' | 'scroll' | 'magnify') => vi.spyOn(bridge.camera, name);
  return { act: spy('act'), set: spy('set'), drag: spy('drag'), endDrag: spy('endDrag'), scroll: spy('scroll'), magnify: spy('magnify') };
}

it('取消 leaves without saving, also before any edit, and a failure shows', async () => {
  const calls = mount({ ...FULL, editing: false });
  calls.act.mockRejectedValueOnce({ code: 'failed', detail: '角色画面忙' });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(calls.act.mock.calls).toEqual([['cancel']]);
  expect((await screen.findByRole('alert')).textContent).toBe('镜头调整失败：角色画面忙');
});

it('Esc in a box with a typed angle puts the angle back; the next one leaves', () => {
  const calls = mount(FULL);
  const box = screen.getByRole<HTMLInputElement>('spinbutton', { name: '水平' });
  fireEvent.change(box, { target: { value: '90' } });
  fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(box, { key: 'Escape', isComposing: true });
  expect(box.value).toBe('90');
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(box.value).toBe('12.0');
  expect(calls.act).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(calls.act.mock.calls).toEqual([['cancel']]);
  expect(calls.set).not.toHaveBeenCalled();
});

it('a drag over her turns the camera until the button is up, a wheel zooms, a pinch magnifies', () => {
  const calls = mount(FULL);
  const area = screen.getByRole('application', { name: '镜头' });
  fireEvent.mouseDown(area, { clientX: 100, clientY: 400, button: 0 });
  fireEvent.mouseMove(window, { clientX: 110, clientY: 395 });
  fireEvent.mouseMove(window, { clientX: 112, clientY: 395 });
  fireEvent.mouseUp(window, { clientX: 112, clientY: 395 });
  fireEvent.mouseMove(window, { clientX: 150, clientY: 395 });
  expect(calls.drag.mock.calls).toEqual([[10, -5], [2, 0]]);
  expect(calls.endDrag).toHaveBeenCalledTimes(1);
  fireEvent.wheel(area, { deltaY: 3, deltaMode: 1 });
  fireEvent.wheel(area, { deltaY: 10, ctrlKey: true });
  expect(calls.scroll.mock.calls).toEqual([[-30]]);
  expect(calls.magnify.mock.calls).toEqual([[-0.1]]);
});

it.each([
  [FULL, '水平', '200', { yaw: 180 }],
  [FULL, '镜头缩放', '50', { zoom: 1 }],
  [BUST, '镜头距离', '400', { distance: 3 }],
  [BUST, '视场角', '90', { fov: 60 }],
  [BUST, '离底边高度', '25', { rise: 0.25 }],
])('a typed value moves the camera, kept in its range: %#', (state, name, text, sent) => {
  const calls = mount(state);
  const box = screen.getByRole('spinbutton', { name });
  act(() => box.focus());
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(calls.set.mock.calls).toEqual([[sent]]);
  expect(calls.act).not.toHaveBeenCalled();
});
