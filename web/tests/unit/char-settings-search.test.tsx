// Settings search over 角色 › 设定 rows: a result lands on its own tab and row; developer-only rows stay out of a normal search.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

function hashQuery(): URLSearchParams {
  const hash = window.location.hash;
  const i = hash.indexOf('?');
  return new URLSearchParams(i < 0 ? '' : hash.slice(i + 1));
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
  window.location.hash = '';
});

describe('settings search · 角色 rows', () => {
  it('opens 描边 on the 画面 tab at its row', async () => {
    await search('描边');
    fireEvent.click(await screen.findByRole('button', { name: /角色描边/ }));
    expect(window.location.hash.startsWith('#/character?')).toBe(true);
    expect(hashQuery().get('tab')).toBe('render');
    expect(hashQuery().get('row')).toBe('rnd.outline');
  });

  it('lists the 画面 quality rows even outside developer mode', async () => {
    setDevMode(false);
    await search('抗锯齿');
    expect(await screen.findByRole('button', { name: /2× SSAA/ })).toBeTruthy();
    cleanup();
    setDevMode(true);
    await search('抗锯齿');
    expect(await screen.findByRole('button', { name: /2× SSAA/ })).toBeTruthy();
  });

  it('finds 角色 › 设定 rows for the words people use for display settings, with developer mode off', async () => {
    setDevMode(false);
    for (const q of ['渲染', '分辨率', '画质', '显示', '帧率', '阴影']) {
      await search(q);
      const away = await screen.findByRole('list', { name: '在别的页' }).catch(() => null);
      expect(away?.querySelectorAll('li').length ?? 0, q).toBeGreaterThan(0);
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
    await screen.findByRole('list', { name: '在别的页' });
    expect(titles().filter((t) => t === '水平旋转')).toHaveLength(1);
  });

  it('finds the kernel picker while 外部执行内核接入 is off, as 内核 draws it', async () => {
    await search('选择内核');
    await screen.findByRole('list', { name: /搜索结果/ });
    expect(titles()).toContain('执行内核');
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
