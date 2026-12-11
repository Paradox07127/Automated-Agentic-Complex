import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { CmdRoot } from '../../src/surfaces/desktop/CmdRoot';
import { DockRoot } from '../../src/surfaces/desktop/DockRoot';
import { logInfo } from '../../src/surfaces/desktop/hooks/useMountedLog';
import { stubMatchMedia } from './mediaStub';

// Each desktop entry writes `mounted <surface> <route>` to native's ui.log through the bridge's `window.logInfo`.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
});

/** Mounts `Root` on a fake stack bridge; the `logInfo` calls. */
function mount(Root: ComponentType, hash: string) {
  window.location.hash = hash;
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  const logInfo = vi.spyOn(bridge.window, 'logInfo');
  window.agenticComplex = bridge;
  const client = createQueryClient();
  render(
    <QueryClientProvider client={client}>
      <Root />
    </QueryClientProvider>,
  );
  return logInfo;
}

describe('mounted lines', () => {
  it.each([
    [BubbleRoot, '#/bubble', 'mounted bubble #/bubble'],
    [DockRoot, '#/dock', 'mounted dock #/dock'],
    [CmdRoot, '#/cmd', 'mounted cmd #/cmd'],
  ] as const)('entry %# sends one window.logInfo', (Root, hash, line) => {
    const logInfo = mount(Root, hash);
    expect(logInfo.mock.calls).toEqual([[line]]);
  });

  it('does nothing outside the shell', () => {
    expect(() => logInfo('x')).not.toThrow();
  });
});
