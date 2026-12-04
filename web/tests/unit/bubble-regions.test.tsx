import { act as flush, cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { useRegions } from '../../src/surfaces/desktop/hooks/useRegions';

// useRegions reports again when an attribute the panel's CSS aligns by moves a card without resizing anything.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Panel({ attr, value }: { attr: string; value: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useRegions(ref);
  return (
    <div ref={ref} {...{ [attr]: value }}>
      <div data-region="" data-glass="" data-card="" />
    </div>
  );
}

describe('useRegions', () => {
  it.each(['data-side', 'data-tip', 'data-mirror', 'data-tail'])('reports the moved card after %s changes', async (attr) => {
    // jsdom lays nothing out: the card stands at the panel's right edge while its root says left, else at its left.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const x = this.hasAttribute('data-card') && this.parentElement?.getAttribute(attr) === 'left' ? 32 : 0;
      return DOMRect.fromRect({ x, y: 0, width: 320, height: 80 });
    });
    const sent = vi.spyOn(getBridge().window, 'setInteractiveRegions');
    const { rerender } = render(<Panel attr={attr} value="right" />);
    await flush(async () => {});
    expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 0, y: 0, width: 320, height: 80 }]);
    rerender(<Panel attr={attr} value="left" />);
    await flush(async () => {});
    expect(sent.mock.calls.at(-1)?.[0]).toEqual([{ x: 32, y: 0, width: 320, height: 80 }]);
    expect(sent.mock.calls.at(-1)?.[1]).toEqual([{ x: 32, y: 0, w: 320, h: 80 }]);
  });
});
