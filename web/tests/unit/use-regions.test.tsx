import { act, cleanup, render } from '@testing-library/react';
import { useRef, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { useRegions } from '../../src/surfaces/desktop/hooks/useRegions';

// useRegions: a desktop panel's clickable regions and its glass card rects, reported to native whenever they move.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

function Panel({ attrs, children }: { attrs?: Record<string, string>; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  return (
    <div ref={ref} {...attrs}>
      {children}
    </div>
  );
}

/** What the panel sends native: each call's regions and glass rects. */
function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return vi.spyOn(bridge.window, 'setInteractiveRegions');
}

describe('useRegions', () => {
  it('sends the glass rects with the regions, one per [data-glass] card that has a size', async () => {
    const sent = mount();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = this.dataset.box?.split(',').map(Number) ?? [0, 0, 0, 0];
      return { left: box[0], top: box[1], width: box[2], height: box[3] } as DOMRect;
    });
    render(
      <Panel>
        <div data-glass="" data-box="16,0,360,120">
          <button data-region="" data-box="28,8,80,22">待处理</button>
        </div>
        <div data-glass="" data-box="0,0,0,0" />
      </Panel>,
    );
    await act(async () => {});
    expect(sent.mock.calls.at(-1)).toEqual([[{ x: 28, y: 8, width: 80, height: 22 }], [{ x: 16, y: 0, w: 360, h: 120 }]]);
  });

  it.each(['data-side', 'data-tip', 'data-mirror', 'data-tail'])('reports the moved card after %s changes', async (attr) => {
    // jsdom lays nothing out: the card stands at the panel's right edge while its root says left, else at its left.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const x = this.hasAttribute('data-card') && this.parentElement?.getAttribute(attr) === 'left' ? 32 : 0;
      return DOMRect.fromRect({ x, y: 0, width: 320, height: 80 });
    });
    const sent = mount();
    const card = <div data-region="" data-glass="" data-card="" />;
    const { rerender } = render(<Panel attrs={{ [attr]: 'right' }}>{card}</Panel>);
    await act(async () => {});
    expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 0, y: 0, width: 320, height: 80 }]);
    rerender(<Panel attrs={{ [attr]: 'left' }}>{card}</Panel>);
    await act(async () => {});
    expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 32, y: 0, width: 320, height: 80 }]);
    expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ x: 32, y: 0, w: 320, h: 80 }]);
  });

  // A desktop panel is ordered out until it reports a region, and a hidden window runs no animation frames.
  it('reports a new region while animation frames are paused', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const sent = mount();
    const { rerender } = render(<Panel />);
    rerender(
      <Panel>
        <button data-region="">指令环</button>
      </Panel>,
    );
    await act(async () => {});
    expect(sent.mock.calls.at(-1)?.[0]).toHaveLength(1);
  });

  // An entry animation moves a card with a transform, which neither ResizeObserver nor MutationObserver sees.
  it('reports the glass rects again when an animation or transition ends', async () => {
    const sent = mount();
    const { container } = render(
      <Panel>
        <div data-glass="" data-region="">
          <span>她的话</span>
        </div>
      </Panel>,
    );
    const card = container.querySelector<HTMLElement>('[data-glass]')!;
    let top = 0;
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, top, 200, 80));
    for (const [i, type] of ['animationend', 'animationcancel', 'transitionend', 'transitioncancel'].entries()) {
      top = 40 + i;
      await act(async () => void card.firstElementChild!.dispatchEvent(new Event(type, { bubbles: true })));
      expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ x: 10, y: top, w: 200, h: 80 }]);
    }
  });
});
