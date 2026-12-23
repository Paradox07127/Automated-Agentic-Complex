import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import errors from '../../../protocol/errors/errors.json';
import { createFakeBridge } from '../../src/bridge/fake';
import { ErrorNotice } from '../../src/features/error';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

it('says the reason and the next step in words, with the raw error only under 详情, and leads to the log and the diagnostics', async () => {
  const bridge = (window.agenticComplex = createFakeBridge({ surface: 'main', still: true }));
  const action = vi.spyOn(bridge.app, 'action').mockResolvedValue();
  const retry = vi.fn();
  const row = errors.errors.find((e) => e.code === 'load_failed')!;
  const { container } = render(<ErrorNotice failure={{ code: 'load_failed', detail: 'Step(si): missing clip idle_01' }} onRetry={retry} />);
  expect(container.textContent).toContain(row.user_reason);
  expect(container.textContent).toContain(row.user_next);
  expect(container.textContent).not.toMatch(/load_failed|missing clip/);
  fireEvent.click(screen.getByRole('button', { name: /详情/ }));
  expect(container.textContent).toMatch(/load_failed.*missing clip idle_01/);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '打开日志' }));
  fireEvent.click(screen.getByRole('button', { name: '复制诊断信息' }));
  expect(action.mock.calls.map((c) => c[0])).toEqual(['reveal_logs', 'copy_diagnostics']);
  expect(await screen.findByText(/已复制/)).toBeTruthy();
});
