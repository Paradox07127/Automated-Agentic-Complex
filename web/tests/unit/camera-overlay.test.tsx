import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CameraOverlayState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { CameraRoot } from '../../src/surfaces/desktop/CameraRoot';
import { isDisabled } from './dom';

// `stack.html#/camera`: the dashed area over her and one small card beside her: the view cube and the 全身 / 近景 / 复位 presets
// (半身: 复位), 水平角 / 俯仰 / 远近 (半身: 视场角) as slider and box, 取消 / 完成; and what each asks native for.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const STATE: CameraOverlayState = { area: { x: 76, y: 351, width: 248, height: 448 }, value: { yaw: 12, pitch: -4, zoom: 1.6 }, editing: true,
  closeup: false, framing: 'full' };
const BUST: CameraOverlayState = { ...STATE, value: { yaw: 12, pitch: -4, distance: 1, fov: 35, head: 0.62, size: 1, rise: 0 }, framing: 'bust' };

function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: CameraOverlayState) => void = () => {};
  vi.spyOn(bridge.camera, 'onState').mockImplementation((cb) => {
    push = cb;
    return () => {};
  });
  const calls = {
    act: vi.spyOn(bridge.camera, 'act'),
    set: vi.spyOn(bridge.camera, 'set'),
    drag: vi.spyOn(bridge.camera, 'drag'),
    endDrag: vi.spyOn(bridge.camera, 'endDrag'),
    scroll: vi.spyOn(bridge.camera, 'scroll'),
    magnify: vi.spyOn(bridge.camera, 'magnify'),
  };
  window.agenticComplex = bridge;
  render(<CameraRoot />);
  return { calls, show: (s: CameraOverlayState) => act(() => push(s)) };
}

const box = (name: string) => screen.getByRole('spinbutton', { name }) as HTMLInputElement;
const type = (el: HTMLInputElement, text: string) => {
  act(() => el.focus());
  fireEvent.change(el, { target: { value: text } });
};
/** 全身, 近景 and 复位 are actions: the same small button each, none of them a choice that stays picked. */
const presets = () => {
  const group = screen.getByRole('group', { name: '预设' });
  expect(group.querySelector('[role="radio"], [aria-checked], [aria-pressed]')).toBeNull();
  const keys = [...group.querySelectorAll('button')];
  expect(new Set(keys.map((b) => b.className)).size).toBe(1);
  return keys.map((b) => b.textContent);
};
const key = (name: string) => screen.getByRole('button', { name });

describe('the camera overlay page', () => {
  it('shows nothing before the state, then the area over her and the card: cube, presets, three rows, 取消 / 完成', () => {
    const { show } = mount();
    expect(screen.queryByRole('region')).toBeNull();
    show(STATE);
    const area = screen.getByRole('application', { name: '镜头' });
    expect([area.style.left, area.style.top, area.style.width, area.style.height]).toEqual(['76px', '351px', '248px', '448px']);
    expect(screen.getByRole('group', { name: '视角方块' })).toBeTruthy();
    expect(presets()).toEqual(['全身', '近景', '复位']);
    expect([box('水平角').value, box('俯仰').value, box('远近').value]).toEqual(['12.0', '-4.0', '160']);
    expect(screen.queryByRole('button', { name: '拍照' })).toBeNull();
    for (const name of ['取消', '完成']) expect(screen.getByRole('button', { name })).toBeTruthy();
    const closeup = () => isDisabled(key('近景'));
    expect(closeup()).toBe(true);
    show({ ...STATE, closeup: true });
    expect(closeup()).toBe(false);
  });

  it('each preset and 完成 ask native for their action; Enter is 完成', () => {
    const { calls, show } = mount();
    show({ ...STATE, closeup: true });
    for (const name of ['全身', '近景', '复位']) fireEvent.click(key(name));
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(calls.act.mock.calls).toEqual([['fullBody'], ['closeup'], ['reset'], ['commit'], ['commit']]);
  });

  it('Esc and 取消 leave without saving, also before any edit', () => {
    const { calls, show } = mount();
    show({ ...STATE, editing: false });
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'a' });
    expect(calls.act.mock.calls).toEqual([['cancel'], ['cancel']]);
  });

  it('a drag on the area sends its travel, a wheel zooms, a pinch magnifies', () => {
    const { calls, show } = mount();
    show(STATE);
    const area = screen.getByRole('application', { name: '镜头' });
    fireEvent.mouseDown(area, { clientX: 100, clientY: 400, button: 0 });
    fireEvent.mouseMove(window, { clientX: 110, clientY: 395 });
    fireEvent.mouseMove(window, { clientX: 112, clientY: 395 });
    fireEvent.mouseUp(window, { clientX: 112, clientY: 395 });
    fireEvent.mouseMove(window, { clientX: 150, clientY: 395 });
    expect(calls.drag.mock.calls).toEqual([[10, -5], [2, 0]]);
    expect(calls.endDrag).toHaveBeenCalledTimes(1);
    fireEvent.wheel(area, { deltaY: -20, deltaMode: 0 });
    fireEvent.wheel(area, { deltaY: 3, deltaMode: 1 });
    fireEvent.wheel(area, { deltaY: 10, ctrlKey: true });
    expect(calls.scroll.mock.calls).toEqual([[20], [-30]]);
    expect(calls.magnify.mock.calls).toEqual([[-0.1]]);
  });

  it('each row box takes a typed value on Enter or blur, kept in its range (全身 pitch ±20); each slider sends its value', () => {
    const { calls, show } = mount();
    show(STATE);
    type(box('水平角'), '200');
    fireEvent.keyDown(box('水平角'), { key: 'Enter' });
    type(box('俯仰'), '-100');
    fireEvent.blur(box('俯仰'));
    type(box('远近'), '50');
    fireEvent.blur(box('远近'));
    fireEvent.change(screen.getByRole('slider', { name: '俯仰' }), { target: { value: '15' } });
    expect(calls.set.mock.calls).toEqual([[{ yaw: 180 }], [{ pitch: -20 }], [{ zoom: 1 }], [{ pitch: 15 }]]);
    expect(calls.act).not.toHaveBeenCalled();
  });

  it('水平角 and 俯仰 boxes read and take the half degrees their sliders step by', () => {
    const { calls, show } = mount();
    show({ ...STATE, value: { yaw: 0.5, pitch: -1.5, zoom: 1.6 } });
    expect([box('水平角').value, box('俯仰').value]).toEqual(['0.5', '-1.5']);
    type(box('水平角'), '10.5');
    fireEvent.keyDown(box('水平角'), { key: 'Enter' });
    type(box('俯仰'), '2.5');
    fireEvent.blur(box('俯仰'));
    expect(calls.set.mock.calls).toEqual([[{ yaw: 10.5 }], [{ pitch: 2.5 }]]);
  });

  it('a face pressed on the cube sets the camera to it, the short way round and inside −180–180; the top looks down on her', () => {
    const { calls, show } = mount();
    show(STATE);
    const face = (name: string) => fireEvent.click(screen.getByRole('button', { name: `镜头转到${name}` }));
    face('右面');
    face('顶面');
    show({ ...STATE, value: { yaw: -170, pitch: 10, zoom: 1 } });
    face('左面');
    face('背面');
    expect(calls.set.mock.calls).toEqual([[{ yaw: -90, pitch: 0 }], [{ yaw: 12, pitch: 20 }], [{ yaw: 90, pitch: 0 }], [{ yaw: -180, pitch: 0 }]]);
  });

  it('a drag on the cube is a drag on her, its release ends it', () => {
    const { calls, show } = mount();
    show(STATE);
    const cube = screen.getByRole('group', { name: '视角方块' });
    cube.setPointerCapture = () => {};
    fireEvent.pointerDown(cube, { pointerId: 1, button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(cube, { pointerId: 1, clientX: 40, clientY: 0 });
    fireEvent.pointerMove(cube, { pointerId: 1, clientX: 60, clientY: 10 });
    fireEvent.pointerUp(cube, { pointerId: 1 });
    expect(calls.drag.mock.calls).toEqual([[40, 0], [20, 10]]);
    expect(calls.endDrag).toHaveBeenCalledTimes(1);
    expect(calls.set).not.toHaveBeenCalled();
  });

  it('半身: only 复位, 俯仰 to ±30 and 视场角 in place of 远近, 20 to 60', () => {
    const { calls, show } = mount();
    show(BUST);
    expect(presets()).toEqual(['复位']);
    const pitch = screen.getByRole('slider', { name: '俯仰' });
    expect([pitch.getAttribute('min'), pitch.getAttribute('max')]).toEqual(['-30', '30']);
    fireEvent.click(screen.getByRole('button', { name: '镜头转到底面' }));
    expect(screen.queryByRole('spinbutton', { name: '远近' })).toBeNull();
    const slider = screen.getByRole('slider', { name: '视场角' });
    expect([slider.getAttribute('min'), slider.getAttribute('max'), (slider as HTMLInputElement).value]).toEqual(['20', '60', '35']);
    fireEvent.change(slider, { target: { value: '52' } });
    type(box('视场角'), '90');
    fireEvent.blur(box('视场角'));
    expect(calls.set.mock.calls).toEqual([[{ yaw: 12, pitch: -30 }], [{ fov: 52 }], [{ fov: 60 }]]);
  });

  it('半身 places her in her box and the box on the screen: 头部高度, 半身大小 and 抬高, in percent, sent as shares; 全身 has none', () => {
    const { calls, show } = mount();
    show(BUST);
    const rows = [['头部高度', '40', '75', '62'], ['半身大小', '50', '200', '100'], ['抬高', '0', '70', '0']] as const;
    for (const [name, min, max, value] of rows) {
      const slider = screen.getByRole('slider', { name });
      expect([slider.getAttribute('min'), slider.getAttribute('max'), (slider as HTMLInputElement).value]).toEqual([min, max, value]);
    }
    fireEvent.change(screen.getByRole('slider', { name: '头部高度' }), { target: { value: '50' } });
    fireEvent.change(screen.getByRole('slider', { name: '半身大小' }), { target: { value: '140' } });
    type(box('抬高'), '25');
    fireEvent.blur(box('抬高'));
    expect(calls.set.mock.calls).toEqual([[{ head: 0.5 }], [{ size: 1.4 }], [{ rise: 0.25 }]]);
    show(STATE);
    for (const [name] of rows) expect(screen.queryByRole('slider', { name })).toBeNull();
  });

  it('confirms camera reset and reports adjustment errors inline', async () => {
    const { calls, show } = mount();
    show(STATE);
    fireEvent.click(key('复位'));
    expect((await screen.findByRole('status')).textContent).toBe('镜头已复位');
    calls.act.mockRejectedValueOnce({ code: 'failed', detail: '角色画面忙' });
    fireEvent.click(key('全身'));
    expect((await screen.findByRole('alert')).textContent).toBe('镜头调整失败：角色画面忙');
  });
});
