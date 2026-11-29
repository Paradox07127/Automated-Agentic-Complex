import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { ConsoleSlot } from '../../src/surfaces/desktop/cmd/console/ConsoleSlot';
import { stubMatchMedia } from './mediaStub';

// Legacy focus recap is still readable, while the menu exposes no focus timer.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.agenticComplex;
});

it('does not show focus presets or start a timer from the menu bar', () => {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  const request = vi.spyOn(bridge.agentd, 'request');
  render(<ConsoleSlot state={null} presence={{ focus: { until: Date.now() / 1000 + 600 } }} close={vi.fn()} />);
  expect(screen.queryByText(/陪我专注|25 分钟|50 分钟/)).toBeNull();
  expect(request).not.toHaveBeenCalledWith('POST', '/focus', expect.anything());
});
