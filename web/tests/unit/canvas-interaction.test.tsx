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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Gives the canvas a `w`×`h` box and its legend a measured `legend` px height (jsdom lays nothing out). */
function sized(w: number, h: number, legend = 0) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const isRoot = (e: Element) => e.matches('[data-stub="Canvas"]');
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return isRoot(this) ? w : 0;
  });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return isRoot(this) ? h : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.querySelector(':scope > span > [data-mark]') ? legend : 0;
  });
}

const viewOf = (world: HTMLElement) => {
  const m = /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([\d.]+)\)/.exec(world.style.transform);
  return { x: Number(m?.[1]), y: Number(m?.[2]), zoom: Number(m?.[3]) };
};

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

  it('marks the selected node\'s wires bold, and dims the rest only with focusWires', () => {
    const { el, container, rerender } = setup({ selected: 'd' });
    const hot = [...container.querySelectorAll('path[data-hot]')].map((p) => p.getAttribute('data-wire')).sort();
    // d is the join's only output: both inputs of the join count.
    expect(hot).toEqual(['a>j', 'c>d', 'c>j', 'j>d']);
    expect(el('[data-dim]')).toBeNull();
    expect(el('[data-node="d"]').getAttribute('aria-pressed')).toBe('true');
    rerender(<Canvas label="功能画布" nodes={NODES} wires={WIRES} joins={JOINS} view={{ x: 0, y: 0, zoom: 1 }} arrange={() => ({})} selected="d" focusWires />);
    expect(el('[data-dim]')).not.toBeNull();
    expect(el('path[data-wire="a>b"]').hasAttribute('data-hot')).toBe(false);
  });

  it('colours a lit wire and a legend line by the tone it names, and leaves the rest as they were', () => {
    const wires = [{ from: 'a', to: 'b', state: 'lit' as const, tone: 'blue' as const }, { from: 'c', to: 'd', state: 'lit' as const }];
    const legend = [{ mark: 'lit' as const, tone: 'blue' as const, label: '接得上' }, { mark: 'lit' as const, label: '前提已开' }];
    const { el, container } = setup({ wires, legend });
    const ab = el('path[data-wire="a>b"]');
    const cd = el('path[data-wire="c>d"]');
    expect(ab.dataset.tone).toBe('blue');
    expect(ab.style.getPropertyValue('--tone')).toBe('var(--ef-mission-accent)');
    expect(cd.dataset.tone).toBeUndefined();
    expect(cd.style.getPropertyValue('--tone')).toBe('');
    const marks = [...container.querySelectorAll<HTMLElement>('[data-mark]')];
    expect(marks.map((m) => [m.dataset.mark, m.style.getPropertyValue('--tone')])).toEqual([
      ['lit', 'var(--ef-mission-accent)'],
      ['lit', ''],
    ]);
  });

  it('draws a hard wire and its legend mark, with no arrowhead: a wire ends on its port', () => {
    const wires = [{ from: 'a', to: 'b', state: 'hard' as const }];
    const { el, container } = setup({ wires, legend: [{ mark: 'hard', label: '会硬切' }] });
    const ab = el('path[data-wire="a>b"]');
    expect(ab.dataset.state).toBe('hard');
    expect(ab.getAttribute('marker-end')).toBeNull();
    expect(container.querySelector('marker')).toBeNull();
    expect((el('[data-mark]') as HTMLElement).dataset.mark).toBe('hard');
  });

  it('colours a lit wire\'s slot by the wire\'s tone, and leaves a hard wire\'s slot orange', () => {
    const wires = [
      { from: 'a', to: 'b', state: 'lit' as const, tone: 'blue' as const, slot: '3 cm' },
      { from: 'c', to: 'd', state: 'hard' as const, tone: 'blue' as const, slot: '46 cm' },
    ];
    const { el } = setup({ wires });
    const ab = el('span[data-wire="a>b"]') as HTMLElement;
    const cd = el('span[data-wire="c>d"]') as HTMLElement;
    expect(ab.dataset.tone).toBe('blue');
    expect(ab.style.getPropertyValue('--tone')).toBe('var(--ef-mission-accent)');
    expect(cd.dataset.state).toBe('hard');
    expect(cd.dataset.tone).toBeUndefined();
    expect(cd.style.getPropertyValue('--tone')).toBe('');
  });

  it('selects a labelled wire by click or keyboard, bolds it, and lets go on blank space or Esc', () => {
    const onSelectWire = vi.fn();
    const wires = [{ from: 'a', to: 'b', state: 'lit' as const, label: 'AI 对话 到 语音' }, { from: 'c', to: 'd' }];
    const { el, root, rerender } = setup({ wires, onSelectWire });
    const hits = screen.getAllByRole('button', { name: 'AI 对话 到 语音' });
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.getAttribute('tabindex')).toBe('0');
    expect(hit.getAttribute('aria-pressed')).toBe('false');
    // An unlabelled wire has no hit area.
    expect(root.querySelectorAll('[data-hit]')).toHaveLength(1);
    fireEvent.pointerDown(hit, { button: 0, pointerId: 1, clientX: 150, clientY: 20 });
    fireEvent.pointerUp(hit, { pointerId: 1, clientX: 150, clientY: 20 });
    fireEvent.click(hit, { detail: 1 });
    expect(onSelectWire.mock.calls).toEqual([['a>b']]);
    fireEvent.keyDown(hit, { key: 'Enter' });
    expect(onSelectWire).toHaveBeenLastCalledWith('a>b');
    rerender(<Canvas label="功能画布" nodes={NODES} wires={wires} view={{ x: 0, y: 0, zoom: 1 }} arrange={() => ({})} selectedWire="a>b" onSelectWire={onSelectWire} />);
    expect(el('path[data-wire="a>b"]').hasAttribute('data-picked')).toBe(true);
    expect(el('path[data-wire="c>d"]').hasAttribute('data-picked')).toBe(false);
    expect(screen.getByRole('button', { name: 'AI 对话 到 语音' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(hit, { key: 'Escape' });
    expect(onSelectWire).toHaveBeenLastCalledWith(null);
    onSelectWire.mockClear();
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(onSelectWire).toHaveBeenCalledWith(null);
  });

  it('selects a labelled wire on an assistive click that carries no pointer, and once on a pointer press', () => {
    const onSelectWire = vi.fn();
    setup({ wires: [{ from: 'a', to: 'b', label: '甲到乙' }], onSelectWire });
    const hit = screen.getByRole('button', { name: '甲到乙' });
    fireEvent.click(hit, { detail: 0 });
    expect(onSelectWire.mock.calls).toEqual([['a>b']]);
    onSelectWire.mockClear();
    fireEvent.pointerDown(hit, { button: 0, pointerId: 1, clientX: 150, clientY: 20 });
    fireEvent.pointerUp(hit, { pointerId: 1, clientX: 150, clientY: 20 });
    fireEvent.click(hit, { detail: 1 });
    expect(onSelectWire.mock.calls).toEqual([['a>b']]);
  });

  it('dims the rest with focusWires when the selected node has no wires', () => {
    const { el } = setup({ nodes: [...NODES, node('e', 0, 400)], selected: 'e', focusWires: true });
    expect(el('[data-dim]')).not.toBeNull();
  });

  it('builds the layout again only when its inputs change, not on a pan', async () => {
    const geometry = await import('../../src/ui/canvas/geometry');
    const spy = vi.spyOn(geometry, 'layout');
    const { root } = setup({ joins: undefined });
    const before = spy.mock.calls.length;
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 130, clientY: 90 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 160, clientY: 80 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 160, clientY: 80 });
    expect(before).toBeGreaterThan(0);
    expect(spy.mock.calls.length).toBe(before);
  });

  it('hands an item dropped from outside over at its world point after a zoom and a pan, lit while dragged over', () => {
    const onDropItem = vi.fn();
    const { root } = setup({ onDropItem, view: { x: 40, y: 20, zoom: 2 } });
    root.getBoundingClientRect = () => ({ left: 100, top: 50, right: 900, bottom: 650, width: 800, height: 600, x: 100, y: 50, toJSON: () => ({}) });
    // Pan by (30, -10): the view is now x 70, y 10, zoom 2.
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 200, clientY: 200 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 230, clientY: 190 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 230, clientY: 190 });
    const data = { types: ['text/plain'], getData: () => 'clip' } as unknown as DataTransfer;
    const send = (type: string, init: MouseEventInit = {}) => {
      const e = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
      Object.defineProperty(e, 'dataTransfer', { value: data });
      act(() => void root.dispatchEvent(e));
      return e;
    };
    const over = send('dragover', { clientX: 300, clientY: 200 });
    expect(over.defaultPrevented).toBe(true);
    expect(root.hasAttribute('data-drop')).toBe(true);
    send('dragleave', { relatedTarget: document.body });
    expect(root.hasAttribute('data-drop')).toBe(false);
    send('dragover', { clientX: 300, clientY: 200 });
    send('drop', { clientX: 370, clientY: 250 });
    expect(onDropItem).toHaveBeenCalledTimes(1);
    expect(onDropItem.mock.calls[0]![0]).toEqual({ x: (370 - 100 - 70) / 2, y: (250 - 50 - 10) / 2 });
    expect(onDropItem.mock.calls[0]![1]).toBe(data);
    expect(root.hasAttribute('data-drop')).toBe(false);
  });

  it('takes no drop without onDropItem', () => {
    const { root } = setup();
    const e = new MouseEvent('dragover', { bubbles: true, cancelable: true });
    act(() => void root.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(false);
    expect(root.hasAttribute('data-drop')).toBe(false);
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

  it('takes a wire dropped anywhere on a gap as connected to its input, and selects the gap like a node', () => {
    const onConnect = vi.fn();
    const onSelect = vi.fn();
    const gap: CanvasNodeSpec = { id: 's1', x: 300, y: 100, w: 108, h: 66, shape: 'gap', ports: { in: [{ id: 'i', y: 44 }], out: [{ id: 'o', y: 44 }] }, label: '缺过渡' };
    const { el } = setup({ onConnect, onSelect, nodes: [...NODES, gap] });
    const body = el('[data-node="s1"]') as HTMLElement;
    expect(body.dataset.shape).toBe('gap');
    document.elementFromPoint = () => body;
    const from = el('[data-node="a"] [data-port="out"]') as HTMLElement;
    fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 100, clientY: 20 });
    fireEvent.pointerMove(from, { pointerId: 1, clientX: 200, clientY: 80 });
    fireEvent.pointerUp(from, { pointerId: 1, clientX: 340, clientY: 130 });
    expect(onConnect).toHaveBeenCalledWith('a:out', 's1:i', { x: 340, y: 130 });
    fireEvent.click(body);
    expect(onSelect).toHaveBeenLastCalledWith('s1');
  });

  it('presses an add cell instead of selecting or dragging it; it has no ports', () => {
    const onPress = vi.fn();
    const onSelect = vi.fn();
    const onMove = vi.fn();
    const add: CanvasNodeSpec = { id: 'add', x: 0, y: 300, w: 186, h: 62, shape: 'add', label: '导入插件…', onPress };
    const { el } = setup({ onSelect, onMove, nodes: [...NODES, add] });
    const cell = el('[data-node="add"]') as HTMLElement;
    expect(cell.querySelector('[data-port]')).toBeNull();
    fireEvent.pointerDown(cell, { button: 0, pointerId: 1, clientX: 10, clientY: 310 });
    fireEvent.pointerMove(cell, { pointerId: 1, clientX: 60, clientY: 340 });
    fireEvent.pointerUp(cell, { pointerId: 1, clientX: 60, clientY: 340 });
    expect(onMove).not.toHaveBeenCalled();
    expect(cell.style.transform).toBe('translate(0px, 300px)');
    fireEvent.click(cell);
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalledWith('add');
  });

  it('draws a trigger capsule, a badge, and ports at the height they name', () => {
    const trig: CanvasNodeSpec = { id: 't', x: 0, y: 300, w: 124, h: 50, shape: 'trigger', ports: { in: [], out: [{ id: 'o', y: 25 }] }, label: '触发', badge: '插件' };
    const { el } = setup({ nodes: [...NODES, trig] });
    const t = el('[data-node="t"]') as HTMLElement;
    expect(t.dataset.shape).toBe('trigger');
    expect((t.querySelector('[data-port="o"]') as HTMLElement).style.top).toBe('25px');
    expect(t.querySelector('[data-badge]')?.textContent).toBe('插件');
    // Ports without a height keep the even spacing.
    expect((el('[data-node="a"] [data-port="out"]') as HTMLElement).style.top).toBe('50%');
  });

  it('lays the ground under the world and moves it with the view', () => {
    const { el, rerender } = setup({ ground: 'dots', view: { x: 40, y: -20, zoom: 1.5 } });
    const g = el('[data-ground]') as HTMLElement;
    expect(g.dataset.ground).toBe('dots');
    expect(g.nextElementSibling?.hasAttribute('data-world')).toBe(true);
    expect([g.style.getPropertyValue('--gx'), g.style.getPropertyValue('--gy'), g.style.getPropertyValue('--gz')]).toEqual(['40px', '-20px', '1.5']);
    rerender(<Canvas label="功能画布" nodes={NODES} arrange={() => ({})} view={{ x: 0, y: 0, zoom: 1 }} />);
    expect(el('[data-ground]')).toBeNull();
  });

  it('keeps a node drag on its own pointer while a second finger presses and lifts elsewhere', () => {
    const onMove = vi.fn();
    const onView = vi.fn();
    const onSelect = vi.fn();
    const { el, root } = setup({ onMove, onView, onSelect });
    const a = el('[data-node="a"]') as HTMLElement;
    const world = el('[data-world]') as HTMLElement;
    fireEvent.pointerDown(a, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(a, { pointerId: 1, clientX: 70, clientY: 50 });
    fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 400, clientY: 400 });
    fireEvent.pointerMove(root, { pointerId: 2, clientX: 450, clientY: 420 });
    fireEvent.pointerUp(root, { pointerId: 2, clientX: 450, clientY: 420 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onView).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(root.hasAttribute('data-panning')).toBe(false);
    expect(viewOf(world)).toEqual({ x: 0, y: 0, zoom: 1 });
    expect(a.style.transform).toBe('translate(60px, 40px)');
    fireEvent.pointerUp(a, { pointerId: 1, clientX: 70, clientY: 50 });
    expect(onMove).toHaveBeenCalledExactlyOnceWith({ a: { x: 60, y: 40 } });
  });

  it('ignores a wheel or pinch during a pan, so the pan neither undoes it nor reports early', () => {
    vi.useFakeTimers();
    const onView = vi.fn();
    const { root, el } = setup({ onView });
    const world = el('[data-world]') as HTMLElement;
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 130, clientY: 90 });
    act(() => {
      root.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -60, clientX: 240, clientY: 120, bubbles: true, cancelable: true }));
    });
    expect(viewOf(world)).toEqual({ x: 30, y: -10, zoom: 1 });
    act(() => vi.advanceTimersByTime(300));
    expect(onView).not.toHaveBeenCalled();
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 140, clientY: 90 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 140, clientY: 90 });
    expect(onView.mock.calls).toEqual([[{ x: 40, y: -10, zoom: 1 }]]);
  });

  it('editor look: the zoom shows as a chip and 整图 fits every node; there is no 整理 and no −/+', () => {
    sized(800, 600);
    const onView = vi.fn();
    const nodes = [node('a', 0, 0), node('b', 2000, 1200)];
    setup({ nodes, wires: [], joins: [], look: 'editor', onView });
    const bar = screen.getByRole('group', { name: '缩放' });
    expect([...bar.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['整图']);
    expect(bar.querySelector('[data-pct]')?.textContent).toBe('100%');
    fireEvent.click(screen.getByRole('button', { name: '整图' }));
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onView.mock.calls[0]![0].zoom).toBeLessThan(1);
  });

  it('tree look without arrange has no 整理; the legend draws its rules and the lock mark', () => {
    const legend = [
      { mark: 'trigger' as const, label: '触发' },
      { mark: 'lit' as const, label: '接得上', sep: true },
      { mark: 'lock' as const, label: '游戏片段', sep: true },
    ];
    const { container } = setup({ arrange: undefined, legend });
    const bar = screen.getByRole('group', { name: '缩放' });
    expect([...bar.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['−', '+', '查看全部']);
    const leg = container.querySelector('[data-legend]')!;
    expect([...leg.children].map((c) => (c.hasAttribute('data-sep') ? '|' : c.textContent))).toEqual(['触发', '|', '接得上', '|', '游戏片段']);
    expect(leg.querySelector('[data-mark="trigger"]')).not.toBeNull();
  });

  it('fits every node above the legend, on first sight and on 看全部', () => {
    sized(800, 600, 40);
    const onView = vi.fn();
    const nodes = [node('a', 0, 0), node('b', 300, 400), node('c', 0, 760)];
    const legend = [{ mark: 'lit' as const, label: '前提已开' }];
    const { root, el } = setup({ nodes, wires: [], joins: [], legend, view: undefined, onView });
    const bottoms = (v: { x: number; y: number; zoom: number }) => nodes.map((n) => (n.y + n.h) * v.zoom + v.y);
    expect(onView).toHaveBeenCalledTimes(1);
    for (const b of bottoms(onView.mock.calls[0]![0])) expect(b).toBeLessThan(600 - 16 - 40);
    fireEvent.pointerDown(root, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 100, clientY: 400 });
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 100, clientY: 400 });
    const bar = screen.getByRole('group', { name: '缩放' });
    fireEvent.click(bar.querySelectorAll('button')[bar.querySelectorAll('button').length - 1]!);
    expect(onView).toHaveBeenCalledTimes(3);
    expect(viewOf(el('[data-world]') as HTMLElement)).toEqual(onView.mock.calls[2]![0]);
    for (const b of bottoms(onView.mock.calls[2]![0])) expect(b).toBeLessThan(600 - 16 - 40);
  });

  it('pans a labelled wire reached by Tab into view', () => {
    sized(800, 600);
    const onView = vi.fn();
    const nodes = [node('a', 0, 0), node('b', 2000, 0)];
    const { el } = setup({ nodes, joins: [], wires: [{ from: 'a', to: 'b', label: '甲到乙' }], onView });
    act(() => (el('[data-hit]') as SVGElement).focus());
    expect(onView).toHaveBeenCalledTimes(1);
    const v = onView.mock.calls[0]![0];
    // The wire's midpoint is (1050, 20) in the world.
    const sx = 1050 * v.zoom + v.x;
    expect(sx).toBeGreaterThan(0);
    expect(sx).toBeLessThan(800);
  });

  it('pans a node reached by Tab into view after a press on the add cell that was released outside', () => {
    sized(800, 600);
    const onView = vi.fn();
    const add: CanvasNodeSpec = { id: 'add', x: 0, y: 100, w: 186, h: 62, shape: 'add', label: '导入插件…', onPress: () => undefined };
    const { el } = setup({ nodes: [node('a', 0, 0), node('b', 2000, 0), add], joins: [], wires: [], onView });
    fireEvent.pointerDown(el('[data-node="add"]'), { button: 0, pointerId: 1, clientX: 10, clientY: 110 });
    act(() => (el('[data-node="b"]') as HTMLElement).focus());
    expect(onView).toHaveBeenCalledTimes(1);
  });

  it('pans a node that an arrow key takes past the edge back into view', () => {
    sized(800, 600);
    const onView = vi.fn();
    const onMove = vi.fn();
    const nodes = [node('a', 0, 0), node('b', 670, 0)];
    setup({ nodes, joins: [], wires: [], selected: 'b', onMove, onView });
    fireEvent.keyDown(screen.getByRole('button', { name: '节点 b' }), { key: 'ArrowRight' });
    expect(onMove).toHaveBeenLastCalledWith({ b: { x: 678, y: 0 } });
    expect(onView).toHaveBeenCalledTimes(1);
    const v = onView.mock.calls[0]![0];
    expect((678 + 100) * v.zoom + v.x).toBeLessThanOrEqual(800);
  });
});
