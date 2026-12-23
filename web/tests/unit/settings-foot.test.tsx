import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string) {
  await pluginsSaved();
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  pluginsReset();
  delete window.agenticComplex;
});

it('only 画面 reads and shows the load of the machine, and 通用 has no 恢复这一页的默认值', async () => {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const usage = vi.spyOn(fake.supervisor, 'usage');
  window.agenticComplex = fake;
  await mount('&group=general');
  await screen.findByRole('radiogroup', { name: '界面主题' });
  expect(screen.queryByText('显卡负载')).toBeNull();
  expect(screen.queryByRole('button', { name: '恢复这一页的默认值' })).toBeNull();
  expect(usage).not.toHaveBeenCalled();
  cleanup();
  await mount('&group=render');
  expect(await screen.findByText('显卡负载')).toBeTruthy();
  expect(await screen.findByRole('button', { name: '恢复这一页的默认值' })).toBeTruthy();
  expect(usage).toHaveBeenCalled();
});

describe('设置: the foot\'s 恢复这一页的默认值', () => {
  it('asks on the same white card on 画面 before it puts the changed rows back', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=render');
    fireEvent.click(await screen.findByRole('switch', { name: '自动近景切换' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: '恢复这一页的默认值' }));
    const card = await screen.findByRole('dialog');
    expect(card.textContent).toContain('自动近景切换');
    expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(card).getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '自动近景切换' }).getAttribute('aria-checked')).toBe('false'));
  });
});
