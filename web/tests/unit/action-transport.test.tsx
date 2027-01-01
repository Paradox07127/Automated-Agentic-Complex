import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ActionProgress } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { Transport, useActionTransport } from '../../src/features/character/Transport';
import { ViewCube } from '../../src/features/character/ViewCube';
import { OperatorPage } from './operatorPage';
import { WithQuery } from './withQuery';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it('a click on the bar seeks there; a drag seeks once, where it is let go', () => {
  // The bar: 200 px wide from x 100.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 8));
  const onControl = vi.fn();
  render(<Transport progress={{ id: 'mmd_a', tS: 10, durationS: 100, paused: false, rate: 1, shiftS: 0, part: null }} onControl={onControl} />);
  const bar = screen.getByRole('slider', { name: '播放进度' });
  fireEvent.pointerDown(bar, { clientX: 150, pointerId: 1, button: 0 });
  fireEvent.pointerUp(bar, { clientX: 150, pointerId: 1, button: 0 });
  fireEvent.pointerDown(bar, { clientX: 120, pointerId: 1, button: 0 });
  fireEvent.pointerMove(bar, { clientX: 260, pointerId: 1 });
  expect(screen.getByRole('group', { name: '播放器' }).textContent).toContain('1:20 / 1:40');
  fireEvent.pointerUp(bar, { clientX: 400, pointerId: 1, button: 0 });
  expect(onControl.mock.calls).toEqual([[{ op: 'seek', at: 25 }], [{ op: 'seek', at: 100 }]]);
});

it('the character page shows the player of a motion on the desktop while she reports it, and a paused one goes on', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const listeners = new Set<(p: ActionProgress | null) => void>();
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => (listeners.add(cb), () => void listeners.delete(cb)));
  vi.spyOn(bridge.avatar, 'playAction').mockResolvedValue();
  const control = vi.spyOn(bridge.avatar, 'controlAction').mockResolvedValue();
  const push = (p: ActionProgress | null) => act(async () => listeners.forEach((l) => l(p)));
  const player = () => screen.queryByRole('group', { name: '播放器' });
  render(<OperatorPage />, { wrapper: WithQuery });
  await act(async () => void fireEvent.click(screen.getByRole('grid', { name: '全部动作' }).querySelector('[data-motion="nod"] button')!));
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: /桌面预览/ })));
  await push({ id: 'nod', tS: 0.5, durationS: 1.2, paused: true, rate: 1, shiftS: 0, part: null });
  await act(async () => void fireEvent.click(within(player()!).getByRole('button', { name: '继续' })));
  expect(control).toHaveBeenCalledWith({ op: 'resume' });
  await push(null);
  expect(player()).toBeNull();
});

it('one pointer at a time drags the bar, and a drag ends with the one it is for', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 8));
  const onControl = vi.fn();
  const of = (id: string) => <Transport progress={{ id, tS: 10, durationS: 100, paused: false, rate: 1, shiftS: 0, part: null }} onControl={onControl} />;
  const { rerender } = render(of('mmd_a'));
  const bar = screen.getByRole('slider', { name: '播放进度' });
  const text = () => screen.getByRole('group', { name: '播放器' }).textContent;
  fireEvent.pointerDown(bar, { clientX: 120, pointerId: 1, button: 0 });
  // A second finger neither moves the first one's drag nor ends it.
  fireEvent.pointerDown(bar, { clientX: 200, pointerId: 2, button: 0 });
  fireEvent.pointerMove(bar, { clientX: 260, pointerId: 2 });
  fireEvent.pointerUp(bar, { clientX: 260, pointerId: 2, button: 0 });
  expect(text()).toContain('0:10 / 1:40');
  expect(onControl).not.toHaveBeenCalled();
  rerender(of('mmd_b'));
  fireEvent.pointerUp(bar, { clientX: 300, pointerId: 1, button: 0 });
  expect(onControl).not.toHaveBeenCalled();
  // The bar is free again, and a pointer taken away from it ends its drag.
  fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1, button: 0 });
  fireEvent.lostPointerCapture(bar, { pointerId: 1 });
  fireEvent.pointerMove(bar, { clientX: 260, pointerId: 1 });
  fireEvent.pointerUp(bar, { clientX: 260, pointerId: 1, button: 0 });
  expect(text()).toContain('0:10 / 1:40');
  expect(onControl).not.toHaveBeenCalled();
});

it('an earlier seek that fails leaves the later one on the bar', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let push: (p: ActionProgress | null) => void = () => {};
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => ((push = cb), () => {}));
  let fail: (e: Error) => void = () => {};
  vi.spyOn(bridge.avatar, 'controlAction').mockImplementationOnce(() => new Promise((_, no) => (fail = no))).mockImplementationOnce(() => new Promise(() => {}));
  const { result } = renderHook(() => useActionTransport(vi.fn()));
  act(() => push({ id: 'mmd_a', tS: 10, durationS: 100, paused: false, rate: 1, shiftS: 0, part: null }));
  act(() => result.current.control({ op: 'seek', at: 20 }));
  act(() => result.current.control({ op: 'seek', at: 60 }));
  await act(async () => fail(new Error('down')));
  expect(result.current.progress?.tS).toBe(60);
});

it('a seek the shell has not answered moves no other dance', () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  let push: (p: ActionProgress | null) => void = () => {};
  vi.spyOn(bridge.avatar, 'onActionProgress').mockImplementation((cb) => ((push = cb), () => {}));
  vi.spyOn(bridge.avatar, 'controlAction').mockImplementation(() => new Promise(() => {}));
  const { result } = renderHook(() => useActionTransport(vi.fn()));
  const report = (id: string, tS: number) => act(() => push({ id, tS, durationS: 100, paused: false, rate: 1, shiftS: 0, part: null }));
  report('mmd_a', 10);
  act(() => result.current.control({ op: 'seek', at: 60 }));
  report('mmd_a', 11);
  expect(result.current.progress?.tS).toBe(60);
  report('mmd_b', 1);
  expect(result.current.progress).toMatchObject({ id: 'mmd_b', tS: 1 });
  expect(result.current.seeking).toBe(false);
  report('mmd_a', 12);
  expect(result.current.progress?.tS).toBe(12);
});

it('a press on the view cube that was let go elsewhere turns nothing', () => {
  const spin = vi.fn();
  render(<ViewCube turn={0} tilt={0} aim={vi.fn()} spin={spin} />);
  const cube = screen.getByRole('group', { name: '视角方块' });
  fireEvent.pointerDown(cube, { clientX: 10, clientY: 10, pointerId: 1, button: 0, buttons: 1 });
  fireEvent.pointerMove(cube, { clientX: 60, clientY: 10, pointerId: 1, buttons: 0 });
  expect(spin).not.toHaveBeenCalled();
  fireEvent.pointerDown(cube, { clientX: 10, clientY: 10, pointerId: 1, button: 0, buttons: 1 });
  fireEvent.pointerMove(cube, { clientX: 60, clientY: 10, pointerId: 1, buttons: 1 });
  expect(spin).toHaveBeenCalledWith(50, 0);
});
