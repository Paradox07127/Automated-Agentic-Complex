import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalCard, CONFIRM_MS } from '../../src/features/approval/ApprovalCard';
import { APPROVALS, pick } from '../../src/mock/fixtures';
import { A1 } from '../../src/mock/fixtures/ids';
import { stubMatchMedia } from './mediaStub';

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([['a double click', 100], ['a click after the window', CONFIRM_MS + 1]])('%s does not approve a dangerous call', (_, gap) => {
  vi.useFakeTimers();
  const onDecide = vi.fn();
  render(<ApprovalCard approval={pick(APPROVALS, A1)} onDecide={onDecide} />);
  const approve = () => screen.getByRole('button', { name: /批准/ });
  fireEvent.click(approve());
  act(() => void vi.advanceTimersByTime(gap));
  fireEvent.click(approve());
  expect(onDecide).not.toHaveBeenCalled();
  expect(approve().textContent).toContain('确认批准');
});
