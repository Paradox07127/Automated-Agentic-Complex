import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type DesktopState } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import { C, LIST, LIST_LINES, listKey, listMax } from '../../src/pages/home/geometry';
import { HomePage } from '../../src/pages/home/Page';
import { useListScroll } from '../../src/pages/home/useListScroll';
import { setDevMode } from '../../src/shell/devMode';
import { pluginsOn, pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '';
  pluginsOn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  pluginsReset();
  localStorage.clear();
  window.location.hash = '';
});

function mount() {
  const root = createRootRoute({ component: HomePage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return screen.findByRole('group', { name: '工具' });
}

const slot = (b: HTMLElement) => b.closest<HTMLElement>('[data-stub="WatchKey"]')!;
const top = (b: HTMLElement) => parseFloat(slot(b).style.top);
const key = (list: HTMLElement, name: string) => within(list).getByRole('button', { name });
const query = () => new URLSearchParams(window.location.hash.split('?')[1]);

describe('home right list', () => {
  // Reduced motion: no fling or spring, so each step lands at once.
  beforeEach(() => document.body.setAttribute('data-reduce-motion', ''));
  afterEach(() => document.body.removeAttribute('data-reduce-motion'));

  it('scrolls by a drag and lets the click it ends in through to nothing', async () => {
    const list = await mount();
    const first = key(list, '定时');
    const rest = top(first);
    fireEvent.pointerDown(first, { button: 0, clientY: 300 });
    fireEvent.pointerMove(window, { clientY: 290 });
    fireEvent.pointerMove(window, { clientY: 240 });
    fireEvent.pointerUp(window, { clientY: 240 });
    expect(top(first)).toBeLessThan(rest);
    fireEvent.click(first);
    expect(window.location.hash).toBe('');
    fireEvent.click(first);
    expect(query().get('tab')).toBe('sched');
  });
});

describe('home right list at its ends', () => {
  it('goes back in one move while a trackpad keeps coasting against the end', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const { result } = renderHook(() => useListScroll(300, 372, 1));
    const seen: number[] = [];
    // The events of a coast come unevenly: none, one or two in a frame.
    for (let i = 0; i < 75; i++) {
      act(() => {
        for (let k = 0; k < [1, 2, 0, 1, 0, 2][i % 6]!; k++) result.current.onWheel({ deltaX: 0, deltaY: Math.min(-60 * 0.95 ** i, -1), deltaMode: 0, timeStamp: i * 16 + k } as never);
        for (const f of frames.splice(0)) f(i * 16);
      });
      seen.push(result.current.pos);
    }
    expect(Math.min(...seen)).toBeLessThan(-1);
    const back = seen.slice(seen.indexOf(Math.min(...seen)));
    expect(back.filter((p, i) => i > 0 && p < back[i - 1]!)).toEqual([]);
    expect(back[25]).toBe(0);
  });

  describe('while it moves', () => {
    const frames: FrameRequestCallback[] = [];
    let now = 0;
    const play = (n: number) => {
      for (let i = 0; i < n; i++) act(() => frames.splice(0).forEach((f) => f((now += 16))));
    };
    beforeEach(() => {
      frames.length = now = 0;
      vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
      vi.stubGlobal('cancelAnimationFrame', () => {});
    });

    it('a wheel turn ends a fling', () => {
      const { result } = renderHook(() => useListScroll(3000, 372, 1));
      act(() => result.current.onPointerDown({ button: 0, clientY: 900 } as never));
      const at = (type: string, clientY: number, timeStamp: number) => {
        const e = new MouseEvent(type, { clientY });
        Object.defineProperty(e, 'timeStamp', { value: timeStamp });
        act(() => void window.dispatchEvent(e));
      };
      [890, 850, 800, 750].forEach((y, i) => at('pointermove', y, i * 10));
      at('pointerup', 750, 35);
      play(3);
      const flung = result.current.pos;
      expect(flung).toBeGreaterThan(160);
      act(() => result.current.onWheel({ deltaX: 0, deltaY: -100, deltaMode: 0, timeStamp: 100 } as never));
      play(20);
      expect(result.current.pos).toBeCloseTo(flung - 22.5);
    });

    it('a list that gets shorter stops at its new end', () => {
      const { result, rerender } = renderHook(({ max }) => useListScroll(max, 372, 1), { initialProps: { max: 300 } });
      act(() => result.current.reveal(300));
      play(1);
      rerender({ max: 100 });
      play(30);
      expect(result.current.pos).toBe(100);
    });
  });

  it('keeps the keys clear of the lines over and under them, with five rows at rest', () => {
    const [over, under] = LIST_LINES;
    expect(over.top + over.height).toBeLessThanOrEqual(C.y + LIST.top);
    expect(under.top).toBeGreaterThanOrEqual(C.y + LIST.bottom);
    expect(listKey(0, 0).box.top).toBeGreaterThanOrEqual(C.y + LIST.top + LIST.fade);
    expect(listMax(10)).toBe(0);
  });

  it('shows each arrow only while there is more that way', async () => {
    document.body.setAttribute('data-reduce-motion', '');
    const list = await mount();
    const more = () => [...list.querySelectorAll<HTMLElement>('[data-line]')].map((l) => l.dataset.more !== undefined);
    expect(more()).toEqual([false, true]);
    fireEvent.wheel(key(list, '搜索'), { deltaY: 100 });
    expect(more()).toEqual([true, true]);
    fireEvent.wheel(key(list, '搜索'), { deltaY: 9999 });
    expect(more()).toEqual([true, false]);
    document.body.removeAttribute('data-reduce-motion');
  });
});

describe('home right list keys', () => {
  it('has no key for a feature that is off, and has it once the feature is on', async () => {
    pluginsReset();
    setDevMode(false);
    const list = await mount();
    expect(within(list).queryByRole('button', { name: '回顾' })).toBeNull();
    act(() => pluginsOn());
    fireEvent.click(key(list, '回顾'));
    expect(query().get('view')).toBe('activity');
  });

  it('ends 免打扰 and 协作 while they run', async () => {
    vi.spyOn(getBridge().desktop, 'onState').mockImplementation((f) => {
      f({ quiet: true, live: { on: true, phase: 'live' } } as unknown as DesktopState);
      return () => {};
    });
    const action = vi.spyOn(getBridge().desktop, 'action').mockResolvedValue(undefined as never);
    const list = await mount();
    key(list, '结束免打扰');
    fireEvent.click(key(list, '结束协作'));
    expect(action).toHaveBeenCalledWith('collaborate', 'stop');
  });
});
