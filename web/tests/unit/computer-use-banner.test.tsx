// 操作电脑 banner: it follows the shell's computer-use state whatever the cached plug-in switches say.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge, type ComputerUseState } from '../../src/bridge';
import { ComputerUseBanner } from '../../src/shell/ComputerUseBanner';
import { pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

it('shows an acting session with its stop button even when the plug-in switches could not be read', async () => {
  const cu = getBridge().computerUse;
  let push: (s: ComputerUseState) => void = () => {};
  vi.spyOn(cu, 'onState').mockImplementation((cb) => ((push = cb), () => {}));
  vi.spyOn(cu, 'state').mockResolvedValue({ granted: ['observation'], active: false });
  // A failed /capabilities read leaves the switches at their defaults, with 屏幕识读 and 电脑操作 off.
  pluginsReset();
  render(<ComputerUseBanner />);
  act(() => push({ granted: ['observation', 'control'], active: true }));
  const banner = (await screen.findByText('电脑操作进行中')).closest('[role="status"]') as HTMLElement;
  expect(within(banner).getByRole('button', { name: '停止' })).toBeTruthy();
});

it('a session that ends right after the snapshot was taken leaves no banner', async () => {
  const cu = getBridge().computerUse;
  let push: ((s: ComputerUseState) => void) | null = null;
  vi.spyOn(cu, 'onState').mockImplementation((cb) => ((push = cb), () => {}));
  vi.spyOn(cu, 'state').mockImplementation(async () => {
    // The shell pushes the end only to pages subscribed by then; the snapshot it returns is the one from before.
    const subscribed = push;
    queueMicrotask(() => subscribed?.({ granted: [], active: false }));
    return { granted: ['control'], active: true };
  });
  render(<ComputerUseBanner />);
  await act(async () => {});
  expect(screen.queryByText('电脑操作进行中')).toBeNull();
});

it('logs a failed read of the state, but not a shell without computer control', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const read = vi.spyOn(getBridge().computerUse, 'state');
  for (const [code, logged] of [['not_implemented', 0], ['failed', 1]] as const) {
    read.mockRejectedValue(Object.assign(new Error(code), { code }));
    render(<ComputerUseBanner />);
    await act(async () => {});
    expect(log).toHaveBeenCalledTimes(logged);
    cleanup();
  }
});
