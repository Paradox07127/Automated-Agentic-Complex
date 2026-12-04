import { act as flush, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';

// The bubble's panel on the browser preview (`#/bubble?demo=…`, no shell): one panel size per mode, whatever the card
// says, a notice strip in the text card's panel, and a card either as wide as its one-row text or 320.

stubMatchMedia();
document.documentElement.dataset.surface = 'stack';

/** ResizeObserver callbacks, fired by `relayout` as a layout pass would. */
const observed = new Set<ResizeObserverCallback>();
const relayout = () => flush(async () => observed.forEach((cb) => cb([], {} as ResizeObserver)));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe() {
        observed.add(this.cb);
      }
      unobserve() {}
      disconnect() {
        observed.delete(this.cb);
      }
    },
  );
  // jsdom lays nothing out: a box with a set size has it, any other is as big as its text at 15 px on 320 px rows.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const n = (this.textContent ?? '').length;
    const width = parseFloat(this.style.width) || Math.min(320, n * 15);
    const height = parseFloat(this.style.height) || Math.ceil((n * 15) / 320) * 24;
    return DOMRect.fromRect({ x: 0, y: 0, width, height });
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    font: '',
    measureText: (t: string) => ({ width: [...t].length * 15 }),
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  cleanup();
  observed.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  stubMatchMedia();
  window.location.hash = '';
  localStorage.clear();
});

describe('the bubble panel', () => {
  it('keeps one size from her thinking through her streaming line to its end', async () => {
    vi.useFakeTimers();
    window.location.hash = '#/bubble?demo=speech';
    const sizes = vi.spyOn(getBridge().window, 'setContentSize');
    render(<BubbleRoot />);
    const phases: string[] = [];
    for (let i = 0; i < 60; i++) {
      await flush(async () => vi.advanceTimersByTime(60));
      await relayout();
      const phase = document.querySelector('[data-phase]')?.getAttribute('data-phase');
      if (phase && phases.at(-1) !== phase) phases.push(phase);
    }
    expect(phases).toEqual(['thinking', 'streaming', 'linger']);
    expect(new Set(sizes.mock.calls.map(([s]) => JSON.stringify(s))).size).toBe(1);
  });

  it.each(['speech', 'thought', 'offer'])(
    'demo=%s draws its card 320 wide or as wide as its one-row text',
    async (demo) => {
      window.location.hash = `#/bubble?demo=${demo}&still=1`;
      render(<BubbleRoot />);
      for (let i = 0; i < 5; i++) await flush(async () => {});
      const card = document.querySelector<HTMLElement>('[data-bubble]');
      expect(card).not.toBeNull();
      const width = parseFloat(card!.style.width);
      expect(width === 320 || (width >= 120 && width < 320)).toBe(true);
    },
  );

  it('gives a notice strip the panel of her text card', async () => {
    const size = async (demo: string) => {
      window.location.hash = `#/bubble?demo=${demo}&still=1`;
      const sizes = vi.spyOn(getBridge().window, 'setContentSize');
      render(<BubbleRoot />);
      for (let i = 0; i < 5; i++) await flush(async () => {});
      await relayout();
      const strip = document.querySelector('[data-strip]') != null;
      const last = sizes.mock.calls.at(-1)?.[0];
      cleanup();
      sizes.mockRestore();
      return { strip, last };
    };
    const text = await size('thought');
    expect(text.strip).toBe(false);
    for (const demo of ['reminder', 'done', 'error', 'usage', 'mic', 'loading']) {
      const got = await size(demo);
      expect(got.strip, demo).toBe(true);
      expect(got.last, demo).toEqual(text.last);
    }
  });

  it('gives a one-row line its own width and her long line 320', async () => {
    const ONE = '构建好了，测试也过了。';
    const feed = new Set<(e: StreamEvent) => void>();
    vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((cb) => {
      feed.add(cb);
      return () => feed.delete(cb);
    });
    window.location.hash = '#/bubble?still=1';
    render(<BubbleRoot />);
    await flush(async () => {
      const data = JSON.stringify({ line_id: 'l1', text_delta: ONE, final: true, cancelled: false, error: null, lane: 'character', reason: null });
      feed.forEach((cb) => cb({ event: 'line', id: 'l1', data }));
    });
    expect(document.querySelector<HTMLElement>('[data-bubble]')!.style.width).toBe(`${[...ONE].length * 15 + 2 + 32}px`);
    cleanup();
    window.location.hash = '#/bubble?demo=speech&still=1';
    render(<BubbleRoot />);
    for (let i = 0; i < 5; i++) await flush(async () => {});
    expect(document.querySelector<HTMLElement>('[data-bubble]')!.style.width).toBe('320px');
  });
});
