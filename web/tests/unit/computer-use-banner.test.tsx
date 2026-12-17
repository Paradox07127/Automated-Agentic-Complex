// 操作电脑 banner: it reads and follows the shell's computer-use state only while 屏幕识读 or 电脑操作 is on.
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { ComputerUseBanner } from '../../src/shell/ComputerUseBanner';
import { pluginsOn, pluginsReset } from './plugins';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

it('asks nothing while 屏幕识读 and 电脑操作 are off, and reads the state once one is on', () => {
  const cu = getBridge().computerUse;
  const state = vi.spyOn(cu, 'state');
  const onState = vi.spyOn(cu, 'onState');
  pluginsReset();
  render(<ComputerUseBanner />);
  expect([state.mock.calls.length, onState.mock.calls.length]).toEqual([0, 0]);
  cleanup();
  pluginsOn('screen_reading');
  render(<ComputerUseBanner />);
  expect([state.mock.calls.length, onState.mock.calls.length]).toEqual([1, 1]);
});
