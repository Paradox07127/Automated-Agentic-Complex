import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useStreamScroll } from '../../src/pages/chat/useStreamScroll';

afterEach(() => vi.unstubAllGlobals());

it('the stream follows new words at the bottom, and stays put once the user scrolled up, held there while rows above change height', () => {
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
  expect(el.style.overflowAnchor).toBe('none');
  scroll(300);
  grow();
  expect(top).toBe(300);
  expect(el.style.overflowAnchor).toBe('');
  scroll(1000);
  grow();
  expect(top).toBe(1200);
  expect(el.style.overflowAnchor).toBe('none');
});

it('a link to a turn keeps it centred while the rows around it take their heights', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const box = document.createElement('div');
  box.innerHTML = '<div data-kind="ai" data-sel></div>';
  let above = 5000;
  Object.defineProperty(box, 'clientHeight', { get: () => 400 });
  box.firstElementChild!.getBoundingClientRect = () => ({ top: above - box.scrollTop }) as DOMRect;
  renderHook(() => useStreamScroll({ current: box }, 'turn-1', [], 'conv-a'));
  expect(box.scrollTop).toBe(4800);
  above += 420;
  frames.shift()!(0);
  expect(box.scrollTop).toBe(5220);
});
