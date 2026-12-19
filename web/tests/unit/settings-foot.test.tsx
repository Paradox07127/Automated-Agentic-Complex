// 设置 rows hold their title and control; the pointed, focused or selected row's description is in the page's foot line.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { featureRows } from '../../src/pages/settings/registry';
import { SRow, SRowFoot, SRowFootScope } from '../../src/ui';
import { pluginsOn, pluginsReset, pluginsSaved } from './plugins';

async function mount(search: string) {
  await pluginsSaved();
  const root = createRootRoute({ component: SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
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

const row = async (id: string) => {
  await waitFor(() => expect(document.querySelector(`[data-row="${id}"]`)).not.toBeNull());
  return document.querySelector<HTMLElement>(`[data-row="${id}"]`)!;
};
const foot = () => document.querySelector('[data-stub="FootBar"] [data-stub="SRowFoot"]')!;

describe('设置: the foot line', () => {
  it('shows the pointed row\'s title and description; the row keeps it only for screen readers', async () => {
    pluginsOn();
    await mount('&group=general');
    const theme = await row('appTheme');
    expect(foot().textContent).toBe('');
    const desc = document.getElementById(theme.getAttribute('aria-describedby')!)!;
    expect(desc.textContent).toBe('选择「跟随系统」时将自动匹配系统浅色/深色模式');
    expect(theme.hasAttribute('data-foot')).toBe(true);
    fireEvent.mouseEnter(theme);
    expect(foot().textContent).toBe('界面主题选择「跟随系统」时将自动匹配系统浅色/深色模式');
    fireEvent.mouseLeave(theme);
    expect(foot().textContent).toBe('');
  });

  it('keeps a short subtitle on the four rows whose title alone does not say what the choice does', async () => {
    pluginsOn();
    await mount('&group=general');
    for (const [id, sub] of [
      ['winBg', '磨砂模式可透出后方桌面，不透明模式使用纯色背景'],
      ['reduceMotion', '开启后将停用切页、展开与按键过渡动画'],
      ['replyLang', '跟随对话：角色将使用与您一致的语言回复'],
      ['capHide', '角色与气泡不会出现在录制或共享的画面中'],
    ] as const)
      expect((await row(id)).textContent).toContain(sub);
  });

  it('↓ moves to the next row\'s control without changing the value, and the foot line follows', async () => {
    pluginsOn();
    await mount('&group=general');
    const theme = await row('appTheme');
    const picked = theme.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!;
    act(() => picked.focus());
    fireEvent.keyDown(picked, { key: 'ArrowDown' });
    const bg = await row('winBg');
    expect(bg.contains(document.activeElement)).toBe(true);
    expect(theme.querySelector('[role="radio"][aria-checked="true"]')).toBe(picked);
    expect(bg.hasAttribute('data-sel')).toBe(true);
    expect(foot().textContent).toContain('窗口背景');
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(theme.contains(document.activeElement)).toBe(true);
    expect(foot().textContent).toContain('界面主题');
  });

  it('a search hit opens its row selected', async () => {
    pluginsOn();
    await mount('&group=keys');
    const box = await screen.findByRole('textbox', { name: '搜索设置' });
    fireEvent.change(box, { target: { value: '界面缩放' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(async () => expect((await row('uiZoom')).hasAttribute('data-sel')).toBe(true));
  });

  it('a row whose plug-in is off is unavailable and its details say it is set once on', async () => {
    pluginsOn('light_ai');
    await pluginsSaved();
    // The row is set in its plug-in's details on 功能's canvas.
    const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: ['/?still=1&item=hk_look'] }) });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const look = await row('hk_look');
    expect(look.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('complementary').textContent).toContain('开启后可设置');
  });
});

describe('设置: rows that keep their description in the row', () => {
  it('a row marked to keep it shows it in the row, not in the foot line', () => {
    render(
      <>
        <SRow id="plain" title="参照" desc="参照说明" control="开" />
        <SRowFootScope>
          <SRow data-keep-description id="keep" title="连接" desc="保持连接说明" control="开" />
          <SRowFoot />
        </SRowFootScope>
      </>,
    );
    const r = document.getElementById('set-keep')!;
    expect(document.getElementById('set-keep-desc')!.className).toBe(document.getElementById('set-plain-desc')!.className);
    fireEvent.mouseEnter(r);
    expect(document.querySelector('[data-stub="SRowFoot"]')!.textContent).toBe('');
  });
});

describe('a feature\'s own rows', () => {
  it('lists its card rows and its rows on the settings tabs', () => {
    expect(featureRows('voice')).toEqual(expect.arrayContaining(['mute', 'micDevice', 'hk_ptt', 'hk_talk']));
    expect(featureRows('screen_reading')).toEqual(expect.arrayContaining(['shot', 'hk_look', 'hk_sel']));
    expect(featureRows('harness_bridge')).toEqual(expect.arrayContaining(['acct', 'mainModel']));
    expect(featureRows('voice')).not.toContain('plugins.voice');
  });
});
