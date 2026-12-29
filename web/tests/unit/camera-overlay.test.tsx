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

const FULL: CameraOverlayState = { area: { x: 76, y: 351, width: 248, height: 448 }, value: { yaw: 12, pitch: -4, zoom: 1.6 }, editing: true, closeup: false, framing: 'full',
  standing: { scale: 1, ground: 40, minGround: -200, maxPercent: 200 } };
const BUST: CameraOverlayState = { ...FULL, value: { yaw: 12, pitch: -4, distance: 1, fov: 35, head: 0.62, size: 1, rise: 0, cover: false }, framing: 'bust', standing: null };

function mount(state: CameraOverlayState) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(bridge.camera, 'onState').mockImplementation((cb) => {
    cb(state);
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<CameraRoot />);
  const spy = (name: 'act' | 'set' | 'stand' | 'drag' | 'endDrag' | 'scroll' | 'magnify') => vi.spyOn(bridge.camera, name);
  return { act: spy('act'), set: spy('set'), stand: spy('stand'), drag: spy('drag'), endDrag: spy('endDrag'), scroll: spy('scroll'), magnify: spy('magnify') };
}

it('取消 leaves without saving, also before any edit, and a failure shows', async () => {
  const calls = mount({ ...FULL, editing: false });
  calls.act.mockRejectedValueOnce({ code: 'failed', detail: '角色画面忙' });
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(calls.act.mock.calls).toEqual([['cancel']]);
  expect((await screen.findByRole('alert')).textContent).toBe('调整失败：角色画面忙');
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

it('全身 has her size and height in the camera panel, each reset apart from the camera; 半身 keeps its own rows', () => {
  const calls = mount(FULL);
  const boxes = () => screen.getAllByRole('spinbutton').map((b) => b.getAttribute('aria-label'));
  expect(boxes()).toEqual(['水平', '俯仰', '镜头缩放', '角色大小', '地面高度']);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  fireEvent.click(screen.getByRole('button', { name: '复位' }));
  expect(calls.act.mock.calls).toEqual([['resetStanding'], ['reset']]);
  cleanup();
  mount(BUST);
  expect(boxes()).toEqual(['水平', '俯仰', '镜头距离', '视场角', '头部高度', '缩放', '离底边高度']);
  expect(screen.queryByRole('button', { name: '恢复默认' })).toBeNull();
});

it('a typed size is kept in 50–200 and says when it took the limit, a typed height in its own; neither touches the camera', () => {
  const calls = mount(FULL);
  const type = (name: string, text: string) => {
    const box = screen.getByRole('spinbutton', { name });
    act(() => box.focus());
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'Enter' });
  };
  for (const text of ['10', '137', 'abc', '250']) type('角色大小', text);
  expect(screen.getByRole('status').textContent).toBe('角色大小最大为 200%，已按上限取值');
  type('地面高度', '-900');
  expect(calls.stand.mock.calls).toEqual([[{ scale: 0.5 }], [{ scale: 1.37 }], [{ scale: 2 }], [{ ground: -200 }]]);
  expect(calls.set).not.toHaveBeenCalled();
  expect(calls.act).not.toHaveBeenCalled();
});

it('the panel moves back into the page when a note makes it taller than its place', () => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(260);
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
  mount({ ...FULL, area: { x: 76, y: window.innerHeight - 200, width: 248, height: 200 } });
  const bottom = () => parseFloat(screen.getByRole('region', { name: '调整全身' }).style.top) + height();
  height.mockReturnValue(340);
  const box = screen.getByRole('spinbutton', { name: '角色大小' });
  act(() => box.focus());
  fireEvent.change(box, { target: { value: '250' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect(screen.getByRole('status')).toBeTruthy();
  expect(bottom()).toBeLessThanOrEqual(window.innerHeight);
});

it('the panel stays where it is while the area over her grows under a drag of 角色大小', () => {
  let push: (s: CameraOverlayState) => void = () => {};
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(260);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(300);
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.spyOn(bridge.camera, 'onState').mockImplementation((cb) => {
    push = cb;
    cb(FULL);
    return () => {};
  });
  window.agenticComplex = bridge;
  render(<CameraRoot />);
  const at = () => screen.getByRole('region', { name: '调整全身' }).style.cssText;
  const before = at();
  act(() => push({ ...FULL, area: { x: 26, y: 151, width: 348, height: 648 }, standing: { ...FULL.standing!, scale: 1.5 } }));
  expect(screen.getByRole('application').style.width).toBe('348px');
  expect(at()).toBe(before);
});
