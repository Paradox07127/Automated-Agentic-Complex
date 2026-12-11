// 雷霆大字: the title page (`stack.html#/title`) shows the name from its URL with the English name under it or no line, and
// 设置 › 通用 has its switch, which saves `switchTitle`.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { TitleRoot } from '../../src/surfaces/desktop/TitleRoot';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('the title page', () => {
  it('shows her name with her English name under it', () => {
    window.location.hash = `#/title?${new URLSearchParams({ name: '示例甲', en: 'Example' }).toString()}`;
    render(<TitleRoot />);
    const root = document.querySelector('[data-surface-root="title"]')!;
    expect(root.querySelector('[data-slot="name"]')?.textContent).toBe('示例甲');
    expect(root.querySelector('[data-slot="sub"]')?.textContent).toBe('Example');
    expect(root.querySelector('[data-slot="shadow"]')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('leaves the subtitle line out without an English name', () => {
    window.location.hash = '#/title?name=%E7%A4%BA%E4%BE%8B%E7%94%B2';
    render(<TitleRoot />);
    expect(document.querySelector('[data-slot="name"]')?.textContent).toBe('示例甲');
    expect(document.querySelector('[data-slot="sub"]')).toBeNull();
  });
});

describe('切换角色时的雷霆大字', () => {
  beforeEach(() => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });
  afterEach(() => {
    pluginsReset();
    delete window.agenticComplex;
  });

  it('is a switch in 设置 › 通用, on by default, that saves switchTitle', async () => {
    const save = vi.spyOn(window.agenticComplex!.settings, 'save');
    await pluginsSaved();
    const router = createRouter({ routeTree: createRootRoute({ component: SettingsPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&group=general'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const toggle = await screen.findByRole('switch', { name: '切换角色时显示标题动画' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    await act(async () => void fireEvent.click(toggle));
    expect(save).toHaveBeenCalledWith({ switchTitle: false });
  });
});
