// `stack.html#/annotate`: her annotations over other apps' windows, each with a close button while the pointer is over it.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AnnotateOverlayState } from '../../src/bridge/protocol';
import { AnnotateRoot } from '../../src/surfaces/desktop/AnnotateRoot';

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
  it('draws each kind as its own shape', () => {
    const { container } = mount();
    expect(kind(container, 'box')?.querySelector('rect')).toBeTruthy();
    expect(kind(container, 'ring')?.querySelector('ellipse')).toBeTruthy();
    // The shaft and the two strokes of the head.
    expect(kind(container, 'arrow')?.querySelector('path')?.getAttribute('d')).toMatch(/^M 600 500 L .* M .* L .* L /);
    expect(kind(container, 'pointer')?.querySelector('circle')).toBeTruthy();
    expect(screen.getByText('保存按钮').getAttribute('data-kind')).toBe('label');
    // Nothing takes the pointer until it is over one.
    expect(screen.queryByRole('button')).toBeNull();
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

  it('animates the lines in, and draws them at once when the system reduces motion', () => {
    const moving = mount();
    expect(kind(moving.container, 'box')?.querySelector('rect')?.getAttribute('class')).toMatch(/draw/);
    expect(kind(moving.container, 'pointer')?.querySelector('g')?.getAttribute('class')).toMatch(/fly/);
    expect(screen.getByText('保存按钮').getAttribute('class')).toMatch(/fade/);
    cleanup();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    const calm = mount();
    const animated = calm.container.querySelectorAll('[class*="draw"], [class*="fly"], [class*="fade"]');
    expect(animated).toHaveLength(0);
  });
});
