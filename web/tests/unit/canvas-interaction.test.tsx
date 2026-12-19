import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Canvas, type CanvasNodeSpec, type CanvasProps } from '../../src/ui/canvas';

// jsdom has no pointer capture and no hit testing.
beforeEach(() => {
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

let renders = 0;
function Probe({ name }: { name: string }) {
  renders += 1;
  return <span>{name}</span>;
}

const node = (id: string, x: number, y: number, state: CanvasNodeSpec['state'] = 'off'): CanvasNodeSpec => ({
  id,
  x,
  y,
  w: 100,
  h: 40,
  state,
  label: `节点 ${id}`,
  children: <Probe name={id} />,
});
const NODES = [node('a', 0, 0, 'lit'), node('b', 300, 0), node('c', 300, 200), node('d', 600, 200)];
const WIRES = [
  { from: 'a', to: 'b', state: 'lit' as const },
  { from: 'c', to: 'd' },
];
const JOINS = [{ id: 'j', ins: ['a', 'c'], outs: ['d'], label: '任一' }];

const setup = (extra: Partial<CanvasProps> = {}) => {
  const props: CanvasProps = { label: '功能画布', nodes: NODES, wires: WIRES, joins: JOINS, view: { x: 0, y: 0, zoom: 1 }, arrange: () => ({}), ...extra };
  const r = render(<Canvas {...props} />);
  const el = (sel: string) => r.container.querySelector(sel) as HTMLElement | SVGElement;
  return { ...r, el, root: el('[data-stub="Canvas"]') as HTMLElement };
};

describe('Canvas', () => {
  it('reports a dragged node only when the drag ends, moving it and its wires alone meanwhile', () => {
    const onMove = vi.fn();
    const { el } = setup({ onMove });
    const a = el('[data-node="a"]') as HTMLElement;
    const ab = el('path[data-wire="a>b"]');
    const cd = el('path[data-wire="c>d"]');
    const abBefore = ab.getAttribute('d');
    const cdBefore = cd.getAttribute('d');
    renders = 0;
    fireEvent.pointerDown(a, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(a, { pointerId: 1, clientX: 40, clientY: 30 });
    fireEvent.pointerMove(a, { pointerId: 1, clientX: 70, clientY: 50 });
    expect(onMove).not.toHaveBeenCalled();
    expect(renders).toBe(0);
    expect(a.style.transform).toBe('translate(60px, 40px)');
    expect(ab.getAttribute('d')).not.toBe(abBefore);
    expect(el('path[data-wire="a>j"]').getAttribute('d')).toMatch(/^M160,60 /);
    expect(cd.getAttribute('d')).toBe(cdBefore);
    fireEvent.pointerUp(a, { pointerId: 1, clientX: 70, clientY: 50 });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({ a: { x: 60, y: 40 } });
    // The caller kept the old position: the node and its wires go back.
    expect(a.style.transform).toBe('translate(0px, 0px)');
    expect(ab.getAttribute('d')).toBe(abBefore);
  });

  it('selects on click without moving, and a drag does not select', () => {
    const onSelect = vi.fn();
    const { el } = setup({ onSelect });
    const b = el('[data-node="b"]') as HTMLElement;
    fireEvent.pointerDown(b, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(b, { pointerId: 1, clientX: 50, clientY: 0 });
    fireEvent.pointerUp(b, { pointerId: 1, clientX: 50, clientY: 0 });
    fireEvent.click(b);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.pointerDown(b, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.pointerUp(b, { pointerId: 1, clientX: 0, clientY: 0 });
    fireEvent.click(b);
    expect(onSelect).toHaveBeenCalledWith('b');
  });

  it('marks the selected node\'s wires bold and dims the rest', () => {
    const { el, container } = setup({ selected: 'd' });
    const hot = [...container.querySelectorAll('path[data-hot]')].map((p) => p.getAttribute('data-wire')).sort();
    // d is the join's only output: both inputs of the join count.
    expect(hot).toEqual(['a>j', 'c>d', 'c>j', 'j>d']);
    expect(el('[data-dim]')).not.toBeNull();
    expect(el('[data-node="d"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('walks nodes as buttons with names; arrows move the selected one, Esc lets go', () => {
    const onMove = vi.fn();
    const onSelect = vi.fn();
    setup({ selected: 'b', onMove, onSelect });
    const buttons = screen.getAllByRole('button', { name: /^节点/ });
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['节点 a', '节点 b', '节点 c', '节点 d']);
    expect(buttons.every((b) => b.tabIndex === 0)).toBe(true);
    fireEvent.keyDown(buttons[1]!, { key: 'ArrowRight' });
    expect(onMove).toHaveBeenLastCalledWith({ b: { x: 308, y: 0 } });
    fireEvent.keyDown(buttons[0]!, { key: 'ArrowDown' });
    expect(onMove).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[2]!);
    expect(onSelect).toHaveBeenLastCalledWith('c');
    fireEvent.keyDown(buttons[1]!, { key: 'Escape' });
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('zooms about the pointer and reports the view after the wheel stops', () => {
    vi.useFakeTimers();
    const onView = vi.fn();
    const { root, el } = setup({ view: { x: 40, y: 20, zoom: 1 }, onView });
    act(() => {
      root.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -60, clientX: 240, clientY: 120, bubbles: true, cancelable: true }));
    });
    const world = el('[data-world]') as HTMLElement;
    const m = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([\d.]+)\)/.exec(world.style.transform);
    const [x, y, z] = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
    expect(z).toBeGreaterThan(1);
    // The world point under the pointer stays under it.
    expect((240 - x) / z).toBeCloseTo(200);
    expect((120 - y) / z).toBeCloseTo(100);
    expect(onView).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(300));
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView.mock.calls[0]![0].zoom).toBeCloseTo(z);
  });

  it('pans on a drag over blank space and reports once at the end', () => {
    const onView = vi.fn();
    const onSelect = vi.fn();
    const { root } = setup({ onView, onSelect, selected: 'a' });
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 130, clientY: 90 });
    expect(onView).not.toHaveBeenCalled();
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 130, clientY: 90 });
    expect(onView).toHaveBeenCalledWith({ x: 30, y: -10, zoom: 1 });
    expect(onSelect).not.toHaveBeenCalled();
    // A click on blank space lets go of the selection.
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('reports a wire dragged out of a port with its start and drop, and draws nothing itself', () => {
    const onConnect = vi.fn();
    const { el, container } = setup({ onConnect });
    const from = el('[data-node="b"] [data-port="out"]') as HTMLElement;
    const to = el('[data-node="d"] [data-port="in"]') as HTMLElement;
    document.elementFromPoint = () => to;
    const wires = container.querySelectorAll('path[data-wire]').length;
    fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 400, clientY: 20 });
    fireEvent.pointerMove(from, { pointerId: 1, clientX: 500, clientY: 150 });
    fireEvent.pointerUp(from, { pointerId: 1, clientX: 600, clientY: 220 });
    expect(onConnect).toHaveBeenCalledWith('b:out', 'd:in', { x: 600, y: 220 });
    expect(container.querySelectorAll('path[data-wire]').length).toBe(wires);
  });
});
