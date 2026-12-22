import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Canvas, type CanvasNodeSpec, type CanvasProps } from '../../src/ui/canvas';
import { CanvasWires } from '../../src/ui/canvas/CanvasWires';
import wireStyles from '../../src/ui/canvas/CanvasWires.module.css';
import type { CanvasWireGeom } from '../../src/ui/canvas/geometry';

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

  it('pans on a plain wheel whatever its delta unit, and zooms only with Ctrl or ⌘ or a pinch', () => {
    const { root, el } = setup();
    const world = el('[data-world]') as HTMLElement;
    root.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.wheel(root, { deltaY: 3, deltaMode: 1 });
    expect(viewOf(world).zoom).toBe(1);
    expect(viewOf(world).y).toBeLessThan(0);
    fireEvent.wheel(root, { deltaY: -100, deltaMode: 0, ctrlKey: true, clientX: 400, clientY: 300 });
    expect(viewOf(world).zoom).toBeGreaterThan(1);
  });
});

describe('missing wires', () => {
  it('march toward their gap only for the selected node or wire, and stand as red dashes otherwise', () => {
    // The wires' own rules, under the class name the test build gives `.wire`.
    const css = readFileSync(join(process.cwd(), 'src/ui/canvas/CanvasWires.module.css'), 'utf8')
      .replace(/\.wire\b/g, `.${wireStyles.wire}`)
      .replace(/:global\(([^)]*)\)/g, '$1');
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = css;
    const animation = (el: Element) =>
      [...sheet.sheet!.cssRules].filter((r): r is CSSStyleRule => r instanceof CSSStyleRule && el.matches(r.selectorText) && r.style.getPropertyValue('animation') !== '').map((r) => r.style.getPropertyValue('animation')).at(-1);
    try {
      const wire = (id: string) => ({ id, state: 'missing' as const, d: 'M0 0L10 0', mid: { x: 5, y: 0 } }) as CanvasWireGeom;
      const { container } = render(<CanvasWires wires={[wire('a>b'), wire('b>c'), wire('c>d')]} hot={new Set(['b>c'])} picked="c>d" />);
      const path = (id: string) => container.querySelector(`[data-wire="${id}"]`)!;
      expect(animation(path('a>b'))).toBeUndefined();
      expect(animation(path('b>c'))).toContain('march');
      expect(animation(path('c>d'))).toContain('march');
    } finally {
      sheet.remove();
    }
  });
});
