// 设置 › 行为 / 画面: while it is open she walks clear of the main window (avatar.keepClearOfMain).
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsCtx, type SettingsCtxValue } from '../../src/pages/settings/ctx';
import { CharGroup } from '../../src/pages/settings/groups/Character';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

async function view(avatar: boolean) {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, capabilities: { avatar } });
  const keep = vi.spyOn(window.agenticComplex.avatar, 'keepClearOfMain');
  const r = render(
    <QueryClientProvider client={createQueryClient()}>
      <SettingsCtx.Provider value={{ item: null } as unknown as SettingsCtxValue}>
        <CharGroup tab="render" />
      </SettingsCtx.Provider>
    </QueryClientProvider>,
  );
  await screen.findByRole('region', { name: '画质与性能' });
  // The fake bridge holds the last value it was sent; false until the page asks.
  return { on: () => keep.mock.lastCall?.[0] ?? false, unmount: r.unmount, keep };
}

describe('行为 and 画面 keep her clear of the main window', () => {
  it('turns it on while mounted and off once unmounted', async () => {
    const v = await view(true);
    expect(v.on()).toBe(true);
    v.unmount();
    expect(v.on()).toBe(false);
  });
});
