import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RightList, type ListKey } from '../../src/pages/home/RightList';
import listStyles from '../../src/pages/home/RightList.module.css';
import { useListScroll } from '../../src/pages/home/useListScroll';
import { stubMatchMedia } from './mediaStub';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** `n` keys named 键0…; those at `off` disabled. */
const keysOf = (n: number, off: number[] = []): ListKey[] =>
  Array.from({ length: n }, (_, i) => ({ id: `k${i}`, icon: 'search', title: `键${i}`, off: off.includes(i) ? '这台机器做不了' : undefined, onClick: vi.fn() }));

/** A pointer event on the window at `clientY` with its own clock. */
function pointer(type: string, clientY: number, timeStamp: number) {
  const e = new MouseEvent(type, { clientY });
  Object.defineProperty(e, 'timeStamp', { value: timeStamp });
  window.dispatchEvent(e);
}

/** A press on the list at y 500 dragged up 20 px every 16 ms, as fast as a fling. */
function dragFast(scroll: { current: ReturnType<typeof useListScroll> }) {
  act(() => scroll.current.onPointerDown({ button: 0, clientY: 500 } as never));
  act(() => {
    pointer('pointermove', 490, 0);
    for (let i = 1; i <= 5; i++) pointer('pointermove', 490 - 20 * i, 16 * i);
  });
}

it('lets the keyboard reach a key below the window: it stays focusable there, and ArrowDown from row 5 scrolls row 6 in', () => {
  stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  // The list's own rules, under the class name the test build gives `.list`.
  const css = readFileSync(join(process.cwd(), 'src/pages/home/RightList.module.css'), 'utf8')
    .replace(/\.list\b/g, `.${listStyles.list}`)
    .replace(/:global\(([^)]*)\)/g, '$1');
  const sheet = document.head.appendChild(document.createElement('style'));
  sheet.textContent = css;
  try {
    const { container } = render(<RightList keys={keysOf(14)} scale={1} style={{}} />);
    const keys = [...container.querySelectorAll('button')];
    expect(keys[10]!.closest('[data-out]')).not.toBeNull();
    // A browser does not focus a hidden button: Tab passes over it and focus() does nothing.
    expect(getComputedStyle(keys[10]!).visibility).not.toBe('hidden');
    keys[8]!.focus();
    fireEvent.keyDown(keys[8]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(keys[10]);
    expect(keys[10]!.closest('[data-out]')).toBeNull();
  } finally {
    sheet.remove();
  }
});

it('moves left and right within a row only: a disabled neighbour keeps focus where it is', () => {
  stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  render(<RightList keys={keysOf(6, [1])} scale={1} style={{}} />);
  const keys = screen.getAllByRole('button');
  keys[0]!.focus();
  fireEvent.keyDown(keys[0]!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(keys[0]);
});

it('does not fling a drag held still before its release', () => {
  stubMatchMedia();
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const { result } = renderHook(() => useListScroll(1000, 300, 1));
  dragFast(result);
  act(() => pointer('pointerup', 390, 1080));
  const held = result.current.pos;
  act(() => {
    for (let t = 1100; t <= 1500; t += 16) frames.splice(0).forEach((f) => f(t));
  });
  expect(result.current.pos).toBe(held);
});

it('takes the first keyboard press on a key after a drag let go outside the list', () => {
  stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { result } = renderHook(() => useListScroll(1000, 300, 1));
  dragFast(result);
  // Let go outside: the click goes to no element of the list.
  act(() => pointer('pointerup', 390, 100));
  act(() => vi.runAllTimers());
  const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
  result.current.onClickCapture(click as never);
  expect(click.preventDefault).not.toHaveBeenCalled();
});

it('uses the current action when a home key remains visible across an update', () => {
  stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  const initial = vi.fn();
  const current = vi.fn();
  const list = (onClick: () => void) => (
    <RightList keys={[{ id: 'search', icon: 'search', title: '搜索', onClick }]} scale={1} style={{}} />
  );
  const { rerender } = render(list(initial));
  rerender(list(current));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(initial).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledTimes(1);
});
