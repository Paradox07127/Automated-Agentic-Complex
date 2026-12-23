import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useStreamScroll } from '../../src/pages/chat/useStreamScroll';

afterEach(() => vi.unstubAllGlobals());

it('the stream follows new words at the bottom, and stays put once the user scrolled up', () => {
  const grown: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) {
      grown.push(cb);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (f(0), 0));
  const el = document.createElement('div');
  let height = 1000;
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { get: () => 400 });
  Object.defineProperty(el, 'scrollHeight', { get: () => height });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.max(0, Math.min(v, height - 400))) });
  const grow = () => {
    height += 200;
    grown.forEach((cb) => cb());
  };
  const scroll = (to: number) => {
    el.scrollTop = to;
    el.dispatchEvent(new Event('scroll'));
  };
  renderHook(() => useStreamScroll({ current: el }, null, [], 'conv-a'));
  grow();
  expect(top).toBe(800);
  scroll(300);
  grow();
  expect(top).toBe(300);
  scroll(1000);
  grow();
  expect(top).toBe(1200);
});
