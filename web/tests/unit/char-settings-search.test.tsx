// Settings search over the 行为 and 画面 rows: a result lands on its own group and row; developer-only rows stay out of a normal search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { SettingsPage } from '../../src/pages/settings/Page';
import { labelOf, searchSettings } from '../../src/pages/settings/registry';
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
  it('opens 描边 in 画面 at its row', async () => {
    await search('描边');
    fireEvent.click(await screen.findByRole('button', { name: /角色描边/ }));
    expect(await screen.findByRole('group', { name: '角色描边' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /画面/ }).getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('[data-row="rnd.outline"]')?.className).toMatch(/hl/);
  });

  it('lands 主光源水平角度, 主光源俯仰角度 and 主光源强度 on the one 主光方向 row', async () => {
    for (const q of ['主光源水平角度', '主光源俯仰角度', '主光源强度']) {
      await search(q);
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(q) }));
      await waitFor(() => expect(document.querySelector('[data-pad]')?.className, q).toMatch(/hl/));
      cleanup();
    }
  });

  it('opens 自定义 at a row a search lands in it', async () => {
    setDevMode(false);
    await search('贴图分辨率');
    fireEvent.click(await screen.findByRole('button', { name: /贴图分辨率/ }));
    await waitFor(() => expect(document.querySelector('[data-row="rnd.texLimit"]')?.className).toMatch(/hl/));
  });

  it('lists the 画面 quality rows even outside developer mode', async () => {
    setDevMode(false);
    await search('抗锯齿');
    expect(await screen.findByRole('button', { name: /画面增强/ })).toBeTruthy();
    cleanup();
    setDevMode(true);
    await search('抗锯齿');
    expect(await screen.findByRole('button', { name: /画面增强/ })).toBeTruthy();
  });

  it('finds 画面 rows for the words people use for display settings, with developer mode off', async () => {
    setDevMode(false);
    for (const q of ['渲染', '分辨率', '画质', '显示', '帧率', '阴影']) {
      await search(q);
      const list = await screen.findByRole('list', { name: /搜索结果/ });
      expect([...list.querySelectorAll('li')].some((li) => li.textContent?.includes('设置 › 画面 ›')), q).toBe(true);
      cleanup();
    }
  });
});

describe('settings search · rows the destination draws', () => {
  const titles = () => screen.queryAllByRole('button').map((b) => b.querySelector('span span span')?.textContent ?? '');

  it('leaves the bust camera out while the saved framing is the full body', async () => {
    await search('视场角');
    expect(await screen.findByText(/^未找到「视场角」，/)).toBeTruthy();
    cleanup();
    await search('水平旋转');
    await screen.findByRole('list', { name: /搜索结果/ });
    expect(titles().filter((t) => t === '水平旋转')).toHaveLength(1);
  });

  it('finds the kernel picker while 外部内核接入 is off, as 内核 draws it', async () => {
    await search('选择内核');
    await screen.findByRole('list', { name: /搜索结果/ });
    expect(titles()).toContain('内核');
  });

  it('has no result of its own for a draft set by another row, which its words find instead', () => {
    const ids = (q: string) => searchSettings(q).map((r) => r.id);
    expect(ids('启动方式')).toEqual(['acpAgent']);
    expect(ids('catalog')).toEqual(['svc']);
    expect(labelOf('acpLauncher')).toBe('ACP 启动方式');
    expect(labelOf('piProvider')).toBe('Pi 目录提供方');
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
