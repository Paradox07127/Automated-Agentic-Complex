import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PointerState } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { useHover } from '../../src/surfaces/stack/useHover';

function Two() {
  const a = useHover<HTMLDivElement>();
  const b = useHover<HTMLDivElement>();
  return (
    <>
      <div ref={a.ref} data-testid="a" data-hovered={a.hovered} />
      <div ref={b.ref} data-testid="b" data-hovered={b.hovered} />
    </>
  );
}

const box = (el: HTMLElement, top: number) =>
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 100, top, bottom: top + 50 } as DOMRect);

describe('useHover', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete window.agenticComplex;
  });

  // The shell sends one copy of every pointer push per subscription.
  it('the hovers of one page share one pointer subscription and each still hit-tests its own element', () => {
    const bridge = createFakeBridge({ surface: 'stack', still: true });
    window.agenticComplex = bridge;
    const pushes = new Set<(p: PointerState) => void>();
    const gone = vi.fn();
    const subscribe = vi.spyOn(bridge.window, 'onPointer').mockImplementation((cb) => (pushes.add(cb), () => (pushes.delete(cb), gone())));
    const view = render(<Two />);
    box(view.getByTestId('a'), 0);
    box(view.getByTestId('b'), 100);
    expect(subscribe).toHaveBeenCalledTimes(1);
    act(() => pushes.forEach((cb) => cb({ x: 10, y: 120, inside: true })));
    expect(view.getByTestId('a').dataset.hovered).toBe('false');
    expect(view.getByTestId('b').dataset.hovered).toBe('true');
    view.unmount();
    expect(gone).toHaveBeenCalledTimes(1);
    expect(pushes.size).toBe(0);
  });
});
