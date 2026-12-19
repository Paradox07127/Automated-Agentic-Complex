// 设置 rows hold their title and control; the pointed, focused or selected row's description is in the page's foot line.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { ToastHost } from '../../src/shell/toast';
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
const foot = () => document.querySelector('[role="group"][aria-label="本页设置"] [data-stub="SRowFoot"]')!;

describe('设置: the foot line', () => {
  it('shows the pointed row\'s title and description; the row keeps it only for screen readers', async () => {
    pluginsOn();
    await mount('&group=general');
    const theme = await row('appTheme');
    expect(foot().textContent).toBe('');
    const desc = document.getElementById(theme.getAttribute('aria-describedby')!)!;
    expect(desc.textContent).toBe('跟随系统时，电脑切到深色，窗口也跟着变深。');
    expect(theme.hasAttribute('data-foot')).toBe(true);
    fireEvent.mouseEnter(theme);
    expect(foot().textContent).toBe('界面主题跟随系统时，电脑切到深色，窗口也跟着变深。');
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

  it('功能 has no foot bar until a change waits to be applied', async () => {
    pluginsOn();
    for (const [search, bar] of [
      ['/?still=1', false],
      ['/?still=1&demo=draft', true],
    ] as const) {
      const router = createRouter({ routeTree: createRootRoute({ component: FeaturesPage }), history: createMemoryHistory({ initialEntries: [search] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      await screen.findByRole('complementary');
      expect([search, document.querySelector('[role="group"][aria-label="本页设置"]') != null]).toEqual([search, bar]);
      cleanup();
    }
  });
});

describe('设置: the foot\'s 恢复这一页的默认值', () => {
  it('lists the page\'s changed rows on a white card and puts them back to their defaults', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=general');
    const name = await screen.findByRole('switch', { name: '换角色时显示名字动画' });
    expect(name.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(name);
    await waitFor(() => expect(screen.getByRole('switch', { name: '换角色时显示名字动画' }).getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(screen.getByRole('button', { name: '恢复这一页的默认值' }));
    const card = await screen.findByRole('dialog');
    expect(card.textContent).toContain('换角色时显示名字动画');
    fireEvent.click(within(card).getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: '换角色时显示名字动画' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('says the page is already at its defaults when nothing on it is changed', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=keys');
    render(<ToastHost />);
    await waitFor(() => expect(document.querySelector('[data-row="hk_hide"] kbd')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '恢复这一页的默认值' }));
    expect(await screen.findByText('这一页已经是默认值')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('设置: AI 引擎 holds agentd\'s rows only', () => {
  it('has no 恢复这一页的默认值, since none of its rows has a default on this side', async () => {
    pluginsOn();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=kernel');
    await screen.findByRole('region', { name: '用量上限' });
    expect(screen.queryByRole('button', { name: '恢复这一页的默认值' })).toBeNull();
  });
});

describe('设置: the load bars atop every group', () => {
  afterEach(() => {
    window.location.hash = '';
  });

  it('read the GPU and memory in use and say whether each is high', async () => {
    pluginsOn();
    // board=1: the GPU 78 % busy, 46 % of the memory in use.
    window.location.hash = '#/settings?board=1';
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    await mount('&group=about');
    await waitFor(() => expect(document.getElementById('set-load-gpu')!.textContent).toBe('显卡负载偏高'));
    expect(document.getElementById('set-load-memory')!.textContent).toBe('内存占用正常');
    expect(screen.getByRole('meter', { name: '显卡负载' }).getAttribute('aria-valuenow')).toBe('78');
  });

  it('say so when the system gives no reading', async () => {
    pluginsOn();
    const bridge = createFakeBridge({ surface: 'main', still: true });
    bridge.supervisor.usage = () => Promise.reject(new Error('no usage'));
    window.agenticComplex = bridge;
    await mount('&group=general');
    await waitFor(() => expect(document.getElementById('set-load-gpu')!.textContent).toBe('显卡负载读不到'));
    expect(document.getElementById('set-load-memory')!.textContent).toBe('内存占用读不到');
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
