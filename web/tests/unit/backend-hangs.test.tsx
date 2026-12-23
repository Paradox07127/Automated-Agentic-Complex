import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { BackendDown } from '../../src/features/fix/BackendDown';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('a backend that runs but does not answer for 30 s is not said to be coming back, and leads to 诊断', async () => {
  const snap = await getBridge().app.runtime();
  vi.spyOn(getBridge().app, 'runtime').mockResolvedValue({ ...snap, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'running' } } });
  vi.useFakeTimers();
  render(<BackendDown mode="page" reason="">{null}</BackendDown>);
  await act(async () => {});
  await act(async () => void vi.advanceTimersByTime(29_000));
  expect(screen.getByText('后台服务正在恢复')).toBeTruthy();
  await act(async () => void vi.advanceTimersByTime(2_000));
  expect(screen.getByText('后台服务没有恢复')).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
});
