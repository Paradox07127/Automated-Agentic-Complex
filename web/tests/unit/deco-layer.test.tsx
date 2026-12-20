// The screen's edge ornaments: drawn only with the game's sprites (html[data-kit]), hidden from assistive tech and the pointer.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DecoLayer } from '../../src/ui/game';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.kit;
});

const layer = (c: HTMLElement) => c.querySelector<HTMLElement>('[data-stub="DecoLayer"]')!;

describe('DecoLayer', () => {
  it('renders nothing without the sprites', () => {
    const { container } = render(<DecoLayer />);
    expect(layer(container).hidden).toBe(true);
    expect(layer(container).childElementCount).toBe(0);
  });

  it('draws the ornaments with the sprites, aria-hidden, in the tone asked for', () => {
    document.documentElement.dataset.kit = '';
    const { container } = render(<DecoLayer tone="paper" />);
    const el = layer(container);
    expect(el.hidden).toBe(false);
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.dataset.tone).toBe('paper');
    expect(el.querySelectorAll('[data-deco]').length).toBeGreaterThan(0);
  });

  it('draws no barcode or serial along the bottom edge', () => {
    document.documentElement.dataset.kit = '';
    const { container } = render(<DecoLayer />);
    expect(layer(container).querySelectorAll('[data-deco="barcode"], [data-deco="serial"]')).toHaveLength(0);
  });

  it('appears once the sprites load after it mounted', async () => {
    const { container } = render(<DecoLayer />);
    expect(layer(container).childElementCount).toBe(0);
    await act(async () => {
      document.documentElement.dataset.kit = '';
      await Promise.resolve();
    });
    expect(layer(container).dataset.tone).toBe('dark');
    expect(layer(container).childElementCount).toBeGreaterThan(0);
  });
});
