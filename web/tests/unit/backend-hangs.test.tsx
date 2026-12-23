import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { PageReads } from '../../src/features/fix';
import { ReadIssue } from '../../src/ui';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('a backend that runs but does not answer for 30 s is not said to be coming back, and leads to 诊断', async () => {
  const snap = await getBridge().app.runtime();
  const hung = { ...snap, agentd_connection: 'offline' as const, processes: { ...snap.processes, agentd: { ...snap.processes.agentd, state: 'running' as const } } };
  vi.spyOn(getBridge().app, 'onRuntime').mockImplementation((cb) => (cb(hung), () => {}));
  vi.useFakeTimers();
  render(<PageReads><ReadIssue q={{ status: 'pending', data: undefined }} what="会话" /></PageReads>);
  await act(async () => {});
  await act(async () => void vi.advanceTimersByTime(29_000));
  expect(screen.getByText('后台服务正在恢复')).toBeTruthy();
  await act(async () => void vi.advanceTimersByTime(2_000));
  expect(screen.getByText('后台服务没有恢复')).toBeTruthy();
  expect(screen.getByRole('button', { name: '打开诊断' })).toBeTruthy();
});
