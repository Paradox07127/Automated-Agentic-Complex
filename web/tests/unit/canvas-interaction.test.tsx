import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../../src/i18n';
import { Canvas, revealView } from '../../src/ui/canvas';
import { related } from '../../src/ui/canvas/geometry';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps a node drag on its own pointer while a second finger presses elsewhere, and saves the move once without selecting', () => {
  const onMove = vi.fn();
  const onView = vi.fn();
  const onSelect = vi.fn();
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 0, y: 0, w: 100, h: 40, label: '节点 a' }]} view={{ x: 0, y: 0, zoom: 1 }} onView={onView} selected={null} onSelect={onSelect} onMove={onMove} onArrange={() => {}} legend={[]} />);
  const a = screen.getByRole('button', { name: '节点 a' });
  const root = screen.getByRole('group', { name: '画布' });
  fireEvent.pointerDown(a, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(a, { pointerId: 1, clientX: 70, clientY: 50 });
  fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 400, clientY: 400 });
  fireEvent.pointerMove(root, { pointerId: 2, clientX: 450, clientY: 420 });
  fireEvent.pointerCancel(root, { pointerId: 2 });
  fireEvent.pointerUp(root, { pointerId: 2, clientX: 450, clientY: 420 });
  expect(onMove).not.toHaveBeenCalled();
  fireEvent.pointerUp(a, { pointerId: 1, clientX: 70, clientY: 50 });
  fireEvent.lostPointerCapture(a, { pointerId: 1 });
  fireEvent.click(a, { detail: 1 });
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ a: { x: 60, y: 40 } });
  expect(onView).not.toHaveBeenCalled();
  expect(onSelect).not.toHaveBeenCalled();
});

it('an interrupted drag leaves the last saved position and the next keyboard selection intact', () => {
  const move = vi.fn();
  const pick = vi.fn();
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 8, y: 12, w: 100, h: 40, label: '节点 a' }]} selected={null} onSelect={pick} onMove={move} onArrange={() => {}} legend={[]} />);
  const node = screen.getByRole('button', { name: '节点 a' });
  const initial = node.style.transform;
  for (const cancel of [() => fireEvent.pointerCancel(node, { pointerId: 1 }), () => fireEvent.lostPointerCapture(node, { pointerId: 1 }), () => fireEvent.keyDown(window, { key: 'Escape' }), () => fireEvent.blur(window)]) {
    fireEvent.pointerDown(node, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(node, { pointerId: 1, clientX: 70, clientY: 50 });
    expect(node.style.transform).not.toBe(initial);
    cancel();
    fireEvent.pointerUp(node, { pointerId: 1 });
    expect(node.style.transform).toBe(initial);
    expect(move).not.toHaveBeenCalled();
  }
  fireEvent.click(node);
  expect(pick).toHaveBeenCalledWith('a');
});

it('goes back to the view it opened with on 看全部 after a pan', () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 0, y: 0, w: 100, h: 40, label: '节点 a' }]} selected={null} onSelect={() => {}} onMove={() => {}} onArrange={() => {}} legend={[]} />);
  const root = screen.getByRole('group', { name: '画布' });
  const view = () => root.querySelector<HTMLElement>('[data-world]')!.style.transform;
  const first = view();
  fireEvent.wheel(root, { deltaX: 300, deltaY: 200 });
  expect(view()).not.toBe(first);
  const panned = view();
  fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(root, { pointerId: 1, clientX: 70, clientY: 50 });
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(view()).toBe(panned);
  fireEvent.click(screen.getByRole('button', { name: '查看全部' }));
  expect(view()).toBe(first);
});

it('a new window size moves a panned tree only to keep a selected node that was in view', () => {
  let width = 1200;
  const resized: (() => void)[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(changed: () => void) { resized.push(changed); } observe() {} disconnect() {} });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 700, y: 0, w: 100, h: 40, label: '节点 a' }]} selected="a" onSelect={() => {}} onMove={() => {}} onArrange={() => {}} legend={[]} />);
  const root = screen.getByRole('group', { name: '画布' });
  const view = () => root.querySelector<HTMLElement>('[data-world]')!.style.transform;
  const resize = (to: number) => { width = to; act(() => resized.forEach((changed) => changed())); };
  fireEvent.wheel(root, { deltaX: 0, deltaY: -20 });
  const near = view();
  resize(100);
  expect(view()).not.toBe(near);
  resize(1200);
  fireEvent.wheel(root, { deltaX: 3000, deltaY: 0 });
  const away = view();
  resize(1190);
  expect(view()).toBe(away);
  vi.unstubAllGlobals();
});

it('opens at full size where the nodes do not all fit, with the selected one in view, and 查看全部 shrinks them to fit', () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(480);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(540);
  const node = (id: string, x: number) => ({ id, x, y: 0, w: 186, h: 62, label: id });
  render(<Canvas label="画布" nodes={[node('a', 0), node('b', 900)]} selected="b" onSelect={() => {}} onMove={() => {}} onArrange={() => {}} legend={[]} />);
  const view = () => screen.getByRole('group', { name: '画布' }).querySelector<HTMLElement>('[data-world]')!.style.transform;
  const [x, zoom] = [Number(/translate\((-?[\d.]+)px/.exec(view())![1]), /scale\(([\d.]+)\)/.exec(view())![1]];
  expect(zoom).toBe('1');
  expect(x + 900).toBeGreaterThanOrEqual(0);
  expect(x + 900 + 186).toBeLessThanOrEqual(480);
  fireEvent.click(screen.getByRole('button', { name: '查看全部' }));
  expect(Number(/scale\(([\d.]+)\)/.exec(view())![1])).toBeLessThan(1);
});

it('the focus coming back to a node picked half out of view moves nothing, and Tab to it still brings it in', () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(700);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400);
  render(<Canvas label="画布" nodes={[{ id: 'a', x: 40, y: 340, w: 100, h: 40, label: '节点 a' }]} selected={null} onSelect={() => {}} onMove={() => {}} onArrange={() => {}} legend={[]} />);
  const node = screen.getByRole('button', { name: '节点 a' });
  const view = () => screen.getByRole('group', { name: '画布' }).querySelector<HTMLElement>('[data-world]')!.style.transform;
  const first = view();
  fireEvent.click(node);
  act(() => node.focus());
  expect(view()).toBe(first);
  act(() => node.blur());
  act(() => node.focus());
  expect(view()).not.toBe(first);
});

it('showing a node larger than the view again leaves the view where it is', () => {
  const big = { x: 100, y: 0, w: 900, h: 40 };
  const size = { w: 400, h: 300 };
  const once = revealView({ x: 0, y: 30, zoom: 1 }, big, size);
  expect(revealView(once, big, size)).toBe(once);
});

it('a moved node takes along the frame of a group that holds only its join', () => {
  const groups = [{ id: 'g', members: ['j'] }, { id: 'other', members: ['z'] }];
  expect([...related('a', [], [{ id: 'j', ins: ['a:o'], outs: ['b:i'] }], groups).groups]).toEqual(['g']);
});
