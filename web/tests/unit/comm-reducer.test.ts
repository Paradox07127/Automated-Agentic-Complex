import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useComm } from '../../src/surfaces/desktop/comm/useComm';
import { desktopHarness } from './desktopHarness';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

it.each([
  ['an accepted turn that never says a word', 120_000, (h: ReturnType<typeof desktopHarness>) => h.push.accepted('a')],
  ['a line whose words stop coming', 240_000, (h: ReturnType<typeof desktopHarness>) => h.push.line('a', '先说')],
])('%s ends as an error, then goes', async (_, cap, start) => {
  vi.useFakeTimers();
  const h = desktopHarness('');
  const { result } = renderHook(() => useComm(null, false));
  const phase = () => result.current[0].bars[0]?.phase;
  await start(h);
  act(() => void vi.advanceTimersByTime(cap - 1));
  expect(phase()).toMatch(/thinking|streaming/);
  act(() => void vi.advanceTimersByTime(1));
  expect(phase()).toBe('error');
  act(() => void vi.advanceTimersByTime(10_000));
  act(() => void vi.advanceTimersByTime(1000));
  expect(phase()).toBeUndefined();
});
