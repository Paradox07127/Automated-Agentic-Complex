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

/** Animation frames held until `run` runs them. */
function frames() {
  let queued: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => (queued.push(cb), queued.length));
  return {
    pending: () => queued.length,
    run: () =>
      act(async () => {
        const now = queued;
        queued = [];
        now.forEach((cb) => cb(performance.now()));
      }),
  };
}

/** What the panel sends native: each call's regions and glass rects. */
function mount() {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  return vi.spyOn(bridge.window, 'setInteractiveRegions');
}

describe('useRegions', () => {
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

  // Her line comes in word by word, and an annotation stroke writes its style every frame.
  it('watches the regions again only when one comes or goes, and reads nothing for a shape drawn inside an SVG', async () => {
    const observe = vi.spyOn(ResizeObserver.prototype, 'observe');
    const sent = mount();
    const { container } = render(
      <Panel>
        <div data-glass="" data-region="">
          <span>她的话</span>
          <svg>
            <path d="M0 0h1" />
          </svg>
        </div>
      </Panel>,
    );
    await act(async () => {});
    const card = container.querySelector<HTMLElement>('[data-glass]')!;
    const rect = vi.spyOn(card, 'getBoundingClientRect');
    const watched = observe.mock.calls.length;
    await act(async () => {
      card.querySelector('span')!.append('，接着说');
      card.className = 'speaking';
    });
    expect(observe.mock.calls.length).toBe(watched);
    expect(rect).toHaveBeenCalled();
    rect.mockClear();
    await act(async () => void card.querySelector('path')!.style.setProperty('stroke-dashoffset', '0.4'));
    expect(rect).not.toHaveBeenCalled();
    await act(async () => void card.append(Object.assign(document.createElement('button'), { textContent: '关闭' }), document.createElement('i')));
    await act(async () => void card.lastElementChild!.previousElementSibling!.setAttribute('data-region', ''));
    expect(observe.mock.calls.length).toBeGreaterThan(watched);
    expect(sent.mock.calls.at(-1)?.[0]).toHaveLength(2);
  });

  // An entry animation moves a card with a transform, which neither ResizeObserver nor MutationObserver sees.
  it('reports the glass rects again when an animation or transition ends', async () => {
    const frame = frames();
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
      await frame.run();
      expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ x: 10, y: top, w: 200, h: 80 }]);
    }
  });

  // Her hover buttons ending their entry send some nine animationend in one frame.
  it('reports once per frame for the animations that end in it, with the last rects, and not for one outside every region', async () => {
    const frame = frames();
    const sent = mount();
    const { container } = render(
      <Panel>
        <div data-glass="" data-region="">
          <span>她的话</span>
        </div>
        <i />
      </Panel>,
    );
    await act(async () => {});
    const card = container.querySelector<HTMLElement>('[data-glass]')!;
    let top = 0;
    const rect = vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => new DOMRect(10, top, 200, 80));
    const reported = sent.mock.calls.length;
    // The browser dispatches each in a task of its own, a microtask checkpoint after each.
    for (const y of [1, 2, 3, 4, 5]) {
      top = y;
      await act(async () => void card.firstElementChild!.dispatchEvent(new Event('animationend', { bubbles: true })));
    }
    expect(rect).not.toHaveBeenCalled();
    await frame.run();
    expect(sent.mock.calls.length).toBe(reported + 1);
    expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ x: 10, y: 5, w: 200, h: 80 }]);
    rect.mockClear();
    await act(async () => void container.querySelector('i')!.dispatchEvent(new Event('transitionend', { bubbles: true })));
    await frame.run();
    expect(frame.pending()).toBe(0);
    expect(rect).not.toHaveBeenCalled();
  });
});
