import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Message, WireTurn } from '../../src/domain';
import { MessageList, type MessageListProps } from '../../src/pages/chat/MessageList';
import { useStreamScroll } from '../../src/pages/chat/useStreamScroll';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

it('a link to a turn keeps it centred while the rows around it take their heights', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const box = document.createElement('div');
  box.innerHTML = '<div data-kind="ai" data-sel></div>';
  let above = 5000;
  Object.defineProperty(box, 'clientHeight', { get: () => 400 });
  box.firstElementChild!.getBoundingClientRect = () => ({ top: above - box.scrollTop }) as DOMRect;
  renderHook(() => useStreamScroll({ current: box }, { turn: 'turn-1' }, [], 'conv-a'));
  expect(box.scrollTop).toBe(4800);
  above += 420;
  frames.shift()!(0);
  expect(box.scrollTop).toBe(5220);
});

it('a day skipped off screen is measured again when an older page adds rows to it', () => {
  let leave = () => {};
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: (e: { isIntersecting: boolean }[]) => void) {
      leave = () => cb([{ isIntersecting: false }]);
    }
    observe() {}
    disconnect() {}
  });
  const at = new Date(2026, 0, 5, 12).getTime();
  const line = (text: string): Message => ({ kind: 'me', text, at });
  const props = { roleName: '祀', headUrl: null, requests: [], emotes: [], roleId: null, names: {}, now: at, failureOf: () => null, selectedTurn: null, onQuote: () => {}, onOpenTrace: () => {} } as unknown as MessageListProps;
  const client = new QueryClient();
  const { container, rerender } = render(<MessageList {...props} messages={[line('b')]} />, {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
  const day = container.firstElementChild as HTMLElement;
  leave();
  expect(day.style.contentVisibility).toBe('auto');
  rerender(<MessageList {...props} messages={[line('a'), line('b')]} />);
  expect(day.style.contentVisibility).toBe('');
});

it('a turn asked for again is scrolled to again, and the stream follows new words once the user is back at the bottom', () => {
  const grown: Array<() => void> = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: () => void) {
      grown.push(cb);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => (f(0), 0));
  const box = document.createElement('div');
  box.innerHTML = '<div data-kind="ai" data-sel></div>';
  let height = 9000;
  let top = 0;
  Object.defineProperty(box, 'clientHeight', { get: () => 400 });
  Object.defineProperty(box, 'scrollHeight', { get: () => height });
  Object.defineProperty(box, 'scrollTop', { get: () => top, set: (v: number) => (top = Math.max(0, Math.min(v, height - 400))) });
  box.firstElementChild!.getBoundingClientRect = () => ({ top: 5000 - top }) as DOMRect;
  const scroll = (to: number) => {
    box.scrollTop = to;
    box.dispatchEvent(new Event('scroll'));
  };
  const grow = () => {
    height += 200;
    grown.forEach((cb) => cb());
  };
  const wire = [{ id: 1, turn_id: 'turn-1', user_text: '问', reply: '答', state: 'completed', started_at: 1, source: 'text' }] as unknown as WireTurn[];
  const { rerender } = renderHook(({ aim }) => useStreamScroll({ current: box }, aim, wire, 'conv-a'), { initialProps: { aim: { turn: 'turn-1' } } });
  expect(top).toBe(4800);
  grow();
  expect(top).toBe(4800);
  scroll(1000);
  rerender({ aim: { turn: 'turn-1' } });
  expect(top).toBe(4800);
  scroll(height);
  grow();
  expect(top).toBe(height - 400);
});
