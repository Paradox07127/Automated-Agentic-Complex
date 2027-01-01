import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalCard, CONFIRM_MS } from '../../src/features/approval/ApprovalCard';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';
import { stubMatchMedia } from './mediaStub';
import { pressKey } from './pressKey';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('a click after the window does not approve a dangerous call', () => {
  vi.useFakeTimers();
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  const approve = () => screen.getByRole('button', { name: /批准/ });
  fireEvent.click(approve());
  act(() => void vi.advanceTimersByTime(CONFIRM_MS + 1));
  fireEvent.click(approve());
  expect(onDecide).not.toHaveBeenCalled();
  expect(approve().textContent).toContain('确认批准');
});

it('a second press after the window, before its timer ran, asks again with the whole time', () => {
  vi.useFakeTimers();
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  const approve = () => screen.getByRole('button', { name: /批准/ });
  fireEvent.click(approve());
  const armed = approve().textContent;
  act(() => void vi.advanceTimersByTime(CONFIRM_MS - 500));
  expect(approve().textContent).not.toBe(armed);
  // The Mac slept: the clock went on and no timer ran.
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + 60_000);
  fireEvent.click(approve());
  expect(onDecide).not.toHaveBeenCalled();
  expect(approve().textContent).toBe(armed);
});

const card = () => screen.getByRole('article');
const button = () => screen.getByRole('button', { name: /批准/ });
it.each([
  ['⏎ on the card', (repeat = false) => void fireEvent.keyDown(card(), { key: 'Enter', repeat })],
  ['⏎ on 批准', (repeat = false) => pressKey(button(), 'Enter', repeat)],
  ['Space on 批准', () => pressKey(button(), ' ')],
])('%s approves a dangerous call on a second press, not at once and not while held', (name, press: (repeat?: boolean) => void) => {
  vi.useFakeTimers();
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  press();
  press();
  if (!name.startsWith('Space')) {
    act(() => void vi.advanceTimersByTime(500));
    press(true);
  }
  expect(onDecide).not.toHaveBeenCalled();
  act(() => void vi.advanceTimersByTime(CONFIRM_MS));
  press();
  act(() => void vi.advanceTimersByTime(500));
  expect(onDecide).not.toHaveBeenCalled();
  press();
  expect(onDecide).toHaveBeenCalledExactlyOnceWith('allow', undefined);
});
