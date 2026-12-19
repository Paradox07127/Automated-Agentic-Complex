// 设置 › 通用: the two desktop display switches; the ⓘ say more than the line beside them.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

beforeEach(() => {
  pluginsOn();
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
  window.location.hash = '';
});

async function mount(search: string, page = SettingsPage) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: page }), history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('设置 › 通用', () => {
  it('holds the recording and switch-title switches', async () => {
    await mount('&group=general');
    expect(await screen.findByRole('switch', { name: '录屏或共享屏幕时把角色藏起来' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: '换角色时显示名字动画' })).toBeTruthy();
  });
});

describe('settings ⓘ', () => {
  it('gives each capability band one plain sentence under its name and an ⓘ that says more', async () => {
    await mount('', FeaturesPage);
    await screen.findByRole('region', { name: '角色能做的' });
    // 「AI 对话」 is a row, not a band.
    const bands = [...document.querySelectorAll('[role="group"][data-row^="plugins."]:not([data-row="plugins.light_ai"])')];
    expect(bands.length).toBeGreaterThan(0);
    for (const b of bands) {
      const tip = b.querySelector('[role="tooltip"]')?.textContent ?? '';
      // The line under the head row (name, ⓘ, switch).
      const line = b.querySelector('h4')?.parentElement?.nextElementSibling;
      expect(line?.querySelector('b'), b.getAttribute('data-row') ?? '').toBeNull();
      expect(line?.textContent, b.getAttribute('data-row') ?? '').toMatch(/^[^│]+。$/);
      expect(tip.length, b.getAttribute('data-row') ?? '').toBeGreaterThan((line?.textContent ?? '').length);
    }
  });
});
