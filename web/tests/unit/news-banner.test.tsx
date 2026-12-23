import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NewsBanner } from '../../src/ui/game';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('the banner turns by itself, and stands still under the pointer so a click opens the item aimed at', () => {
  const go = vi.fn();
  const item = (id: string) => ({ id, kind: '任务', title: id, at: '10:00', go: () => go(id) });
  const banner = (ids: string[]) => <NewsBanner box={{ width: 300, height: 80 }} items={ids.map(item)} />;
  const { container, rerender } = render(banner(['甲', '乙']));
  act(() => void vi.advanceTimersByTime(6000));
  fireEvent.click(screen.getByRole('button', { name: /乙/ }));
  fireEvent.pointerEnter(container.firstElementChild!);
  rerender(banner(['新', '甲', '乙']));
  act(() => void vi.advanceTimersByTime(60_000));
  fireEvent.click(screen.getByRole('button', { name: /乙/ }));
  expect(go.mock.calls.flat()).toEqual(['乙', '乙']);
});
