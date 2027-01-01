import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NewsBanner } from '../../src/ui/game';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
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

it('the banner stays on its item while another window has the focus, and turns again on return', () => {
  const item = (id: string) => ({ id, kind: '任务', title: id, at: '10:00', go: () => {} });
  const focus = vi.mocked(document.hasFocus).mockReturnValue(false);
  render(<NewsBanner box={{ width: 300, height: 80 }} items={['甲', '乙'].map(item)} />);
  act(() => void vi.advanceTimersByTime(60_000 + 6000));
  expect(screen.queryByRole('button', { name: /甲/ })).not.toBeNull();
  focus.mockReturnValue(true);
  act(() => void window.dispatchEvent(new Event('focus')));
  act(() => void vi.advanceTimersByTime(6000));
  expect(screen.queryByRole('button', { name: /乙/ })).not.toBeNull();
});

it('the banner turns again after a focused step key goes away with the other items', () => {
  const item = (id: string) => ({ id, kind: '任务', title: id, at: '10:00', go: () => {} });
  const banner = (ids: string[]) => <NewsBanner box={{ width: 300, height: 80 }} items={ids.map(item)} />;
  const { rerender } = render(banner(['甲', '乙']));
  act(() => screen.getAllByRole('button').find((b) => !/甲/.test(b.textContent + b.getAttribute('aria-label')!))!.focus());
  rerender(banner(['甲']));
  rerender(banner(['甲', '乙']));
  act(() => void vi.advanceTimersByTime(6000));
  expect(screen.queryByRole('button', { name: /乙/ })).not.toBeNull();
});
