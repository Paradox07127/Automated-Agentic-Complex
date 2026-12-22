// `stack.html#/annotate`: her annotations over other apps' windows, each with a close button while the pointer is over it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AnnotateOverlayState } from '../../src/bridge/protocol';
import { AnnotateRoot } from '../../src/surfaces/desktop/AnnotateRoot';
import { inkReach } from '../../src/surfaces/desktop/inkBrush';
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

const rect = { x: 100, y: 100, width: 200, height: 40 };
const ALL: AnnotateOverlayState = {
  annotations: [
    { id: 'b', kind: 'box', rect, drawMs: 300 },
    { id: 'r', kind: 'ring', rect: { ...rect, y: 200 }, drawMs: 300 },
    { id: 'a', kind: 'arrow', rect: { ...rect, y: 300 }, from: { x: 600, y: 500 }, drawMs: 300 },
    { id: 'l', kind: 'label', rect: { ...rect, y: 400 }, text: '保存按钮', drawMs: 300 },
    { id: 'p', kind: 'pointer', rect: { ...rect, y: 500 }, from: { x: 700, y: 100 }, drawMs: 300 },
  ],
};

function mount(state: AnnotateOverlayState = ALL) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  let push: (s: AnnotateOverlayState) => void = () => {};
  vi.spyOn(bridge.annotate, 'onState').mockImplementation((cb) => {
    push = cb;
    cb(state);
    return () => {};
  });
  const calls = {
    dismiss: vi.spyOn(bridge.annotate, 'dismiss'),
    regions: vi.spyOn(bridge.window, 'setInteractiveRegions'),
  };
  window.agenticComplex = bridge;
  const { container } = render(<AnnotateRoot />);
  return { calls, container, show: (s: AnnotateOverlayState) => act(() => push(s)) };
}

const kind = (c: HTMLElement, k: string) => c.querySelector(`[data-kind="${k}"]`);

describe('AnnotateRoot', () => {
  it('keeps a multi-line note beside a corner target and treats its title and body as text', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(310);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(130);
    const x = window.innerWidth - 48, y = window.innerHeight - 30;
    const { container, calls } = mount({ annotations: [
      { id: 'memo', kind: 'note', rect: { x, y, width: 40, height: 20 }, text: '周报\n<em>明细</em>\n三笔未核对', drawMs: 300 },
    ] });
    const note = kind(container, 'note') as HTMLElement;
    expect(Number.parseFloat(note.style.left) + 310).toBeLessThan(x);
    expect(Number.parseFloat(note.style.top) + 130).toBeLessThanOrEqual(window.innerHeight);
    expect(screen.getByText('周报')).toBeTruthy();
    expect(note.textContent).toContain('<em>明细</em>\n三笔未核对');
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.mouseMove(window, { clientX: x - 70, clientY: y - 30 });
    fireEvent.click(screen.getByRole('button', { name: '关闭标注' }));
    expect(calls.dismiss).toHaveBeenCalledWith('memo');
  });

  it('shows the close button over an annotation, reports it as the only region and closes that annotation', async () => {
    const v = mount();
    fireEvent.mouseMove(window, { clientX: 150, clientY: 210 });
    const close = screen.getByRole('button', { name: '关闭标注' });
    await act(async () => {});
    const last = v.calls.regions.mock.calls.at(-1)!;
    expect(last[0]).toHaveLength(1);
    fireEvent.click(close);
    expect(v.calls.dismiss).toHaveBeenCalledWith('r');
    // Away from every annotation the button goes and no region is left.
    fireEvent.mouseMove(window, { clientX: 900, clientY: 50 });
    expect(screen.queryByRole('button')).toBeNull();
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)![0]).toEqual([]);
  });

  it('reports the measured area of a label without intercepting input and releases it on fade', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(209, 182, 124, 26));
    const box = { id: 'target', kind: 'box', rect, text: '地址', drawMs: 300 } as const;
    const v = mount({ annotations: [box] });
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)).toEqual([[], [{ x: 209, y: 182, w: 124, h: 26 }]]);
    await v.show({ annotations: [{ ...box, fading: true }] });
    await act(async () => {});
    expect(v.calls.regions.mock.calls.at(-1)).toEqual([[], []]);
  });
});

describe('ink', () => {
  it('an ink drop has room for its splat at its largest, turned any way', () => {
    // The splat is a square of half side r, up to 1.12 r while it lands; turned 45° its corners reach √2 times that.
    const r = 40;
    expect(inkReach([], [{ c: { x: 0, y: 0 }, r, cell: 1, turn: Math.PI / 4, at: 0 }])).toBeGreaterThanOrEqual(r * 1.12 * Math.SQRT2);
  });
});
