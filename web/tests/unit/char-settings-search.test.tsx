// Settings search over the 行为 and 画面 rows: a result lands on its own group and row; developer-only rows stay out of a normal search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { setDevMode } from '../../src/shell/devMode';

const client = () => createQueryClient();

function mount() {
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&group=about'] }) });
  render(
    <QueryClientProvider client={client()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function search(q: string) {
  mount();
  fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: q } });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

describe('settings search · 行为 and 画面 rows', () => {
  it('opens 自定义 at a row a search lands in it', async () => {
    setDevMode(false);
    await search('贴图分辨率');
    fireEvent.click(await screen.findByRole('button', { name: /贴图分辨率/ }));
    await waitFor(() => expect(document.querySelector('[data-row="rnd.texLimit"]')?.className).toMatch(/hl/));
  });
});

describe('settings search · rows the destination draws', () => {
  const titles = () => screen.queryAllByRole('button').map((b) => b.querySelector('span span span')?.textContent ?? '');

  it('finds the kernel picker while 外部内核接入 is off, as AI 引擎 draws it', async () => {
    await search('选择内核');
    await screen.findByRole('list', { name: /搜索结果/ });
    expect(titles()).toContain('AI 引擎');
  });
});

describe('settings search · Pi-only rows', () => {
  it('leaves 执行命令 and 单次费用上限 out while the kernel is not Pi', async () => {
    await search('执行命令');
    expect(await screen.findByText(/^未找到「执行命令」，/)).toBeTruthy();
    cleanup();
    await search('单次费用上限');
    expect(await screen.findByText(/^未找到「单次费用上限」，/)).toBeTruthy();
  });
});
