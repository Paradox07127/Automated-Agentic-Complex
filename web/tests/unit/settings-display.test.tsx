// 设置 › 通用: the two desktop display switches; the ⓘ say more than the line beside them.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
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

async function mount(search: string) {
  await pluginsSaved();
  const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const row = (id: string) => document.querySelector(`[data-row="${id}"]`) as HTMLElement | null;

describe('设置 › 通用', () => {
  it('holds the recording and switch-title switches, which 交流 no longer has', async () => {
    await mount('&group=general');
    expect(await screen.findByRole('switch', { name: '屏幕录制或共享时隐藏' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: '切换角色时显示标题动画' })).toBeTruthy();
    cleanup();
    await mount('&group=speak');
    await screen.findByRole('region', { name: '通知送达' });
    expect(row('capHide')).toBeNull();
    expect(row('switchTitle')).toBeNull();
  });
});

describe('settings ⓘ', () => {
  it('gives each capability band one plain sentence under its name and an ⓘ that says more', async () => {
    await mount('&group=perm');
    await screen.findByRole('region', { name: '功能' });
    const bands = [...document.querySelectorAll('[role="group"][data-row^="plugins."]')];
    expect(bands.length).toBeGreaterThan(0);
    for (const b of bands) {
      const tip = b.querySelector('[role="tooltip"]')?.textContent ?? '';
      const line = b.querySelector('h4')?.nextElementSibling;
      expect(line?.querySelector('b'), b.getAttribute('data-row') ?? '').toBeNull();
      expect(line?.textContent, b.getAttribute('data-row') ?? '').toMatch(/^[^│]+。$/);
      expect(tip.length, b.getAttribute('data-row') ?? '').toBeGreaterThan((line?.textContent ?? '').length);
    }
  });
});
