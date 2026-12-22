import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useBottomPin } from '../../src/pages/chat/useBottomPin';

afterEach(() => vi.unstubAllGlobals());

/** A 400 px tall scroller over `height` px of content; `scrollTop` clamps as a browser's does. */
function scroller(height: number) {
  const el = document.createElement('div');
  el.appendChild(document.createElement('div'));
  let h = height;
  let top = 0;
  Object.defineProperty(el, 'clientHeight', { get: () => 400 });
  Object.defineProperty(el, 'scrollHeight', { get: () => h });
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.max(0, Math.min(v, h - 400))) });
  const scrollTo = (v: number) => {
    el.scrollTop = v;
    el.dispatchEvent(new Event('scroll'));
  };
  return { el, scrollTo, grow: (by: number) => (h += by) };
}

describe('the stream keeps to the bottom', () => {
  it('follows new content again once the user scrolls back down to the bottom', () => {
    const grown: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) {
        grown.push(cb);
      }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (f(0), 0));
    const s = scroller(1000);
    renderHook(() => useBottomPin({ current: s.el }, true, ['conv-a']));
    expect(s.el.scrollTop).toBe(600);
    s.scrollTo(300);
    s.scrollTo(600);
    s.grow(200);
    grown.forEach((cb) => cb());
    expect(s.el.scrollTop).toBe(800);
  });
});
