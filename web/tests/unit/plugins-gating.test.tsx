// Plug-ins decide which ⌘K actions and settings rows a user can use; 开发者模式 decides which developer pages are listed.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { readRunningTasks } from '../../src/pages/character/api';
import { ChatPage } from '../../src/pages/chat/Page';
import { MemoryPage } from '../../src/pages/memory/Page';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { setDevMode } from '../../src/shell/devMode';
import { DEFAULT_PLUGINS, getPlugins, pluginState } from '../../src/shell/plugins';
import { visibleRoutes } from '../../src/shell/registry';
import { pluginsReset } from './plugins';

beforeEach(() => {
  localStorage.clear();
  pluginsReset();
  setDevMode(false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
  localStorage.clear();
});

/** `group=perm`, the plug-in cards, is the 功能 page. */
async function mount(search: string) {
  const root = createRootRoute({ component: search.includes('group=perm') ? FeaturesPage : SettingsPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1&view=list${search}`] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('plug-in switches', () => {
  it('fill every plug-in from saved settings, a missing or odd value taking the manifest default', () => {
    expect(pluginState({})).toEqual(DEFAULT_PLUGINS);
    expect(DEFAULT_PLUGINS.light_ai).toBe(true);
    expect(Object.entries(DEFAULT_PLUGINS).filter(([, on]) => on).map(([id]) => id)).toEqual(['light_ai', 'voice', 'dance']);
    expect(pluginState({ 'plugins.daily_brief': true, 'plugins.screen_reading': 'yes' })).toEqual({ ...DEFAULT_PLUGINS, daily_brief: true });
  });
});

describe('pages a user is offered', () => {
  it('turn 屏幕识读 and 重新检测 AI 引擎 off in ⌘K while their plug-ins are off', () => {
    const items = (plugins = DEFAULT_PLUGINS) => paletteItems('', visibleRoutes(false), undefined, {}, {}, plugins, { dev: false, saved: plugins, pi: true }, []);
    const kind = (plugins: typeof DEFAULT_PLUGINS, key: string) => items(plugins).find((i) => i.key === key)?.run.kind;
    expect(kind(DEFAULT_PLUGINS, 'look')).toBe('off');
    // 重新检测 AI 引擎 asks /character/runtime, which either AI plug-in answers.
    expect(kind(DEFAULT_PLUGINS, 'recheck')).toBe('recheck');
    expect(kind({ ...DEFAULT_PLUGINS, light_ai: false }, 'recheck')).toBe('off');
    const all = Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as typeof DEFAULT_PLUGINS;
    expect(kind(all, 'look')).toBe('desktop');
    expect(kind(all, 'recheck')).toBe('recheck');
    expect(items(all).map((i) => i.key)).toContain('page-overview');
  });
});

describe('settings rows of a plug-in', () => {
  it('keep developer rows out of 开发者模式 off', async () => {
    await mount('&group=about');
    const fix = await screen.findByRole('region', { name: '排障' });
    for (const gone of ['devparams', 'agentd', 'load']) expect(document.querySelector(`[data-row="${gone}"]`), gone).toBeNull();
    expect(within(fix).getByRole('group', { name: '开发者模式' })).toBeTruthy();
    cleanup();
    setDevMode(true);
    await mount('&group=about');
    await screen.findByRole('region', { name: '排障' });
    for (const back of ['devparams', 'agentd']) expect(document.querySelector(`[data-row="${back}"]`), back).not.toBeNull();
  });
});

describe('core pages with the plug-ins at their defaults', () => {
  function spyPaths() {
    const bridge = getBridge();
    const real = bridge.agentd.request.bind(bridge.agentd);
    const paths: string[] = [];
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      paths.push(path.split('?')[0]!);
      return (await real(method, path, body)) as never;
    });
    return paths;
  }
  // `/agent/interactions` is AI 对话's (PendingReads): a reply may wait for an approval with 派发任务 off.
  const OFF_READS = /^\/(agent\/(tasks|runs)|tasks|schedules|observation|memory\/tasks)(\/|$)/;

  it('read nothing of 派发任务与定时任务, 屏幕感知 or 日报与简报 on 对话 and 记忆, and 记忆 opens on 档案 with 项目 and 回顾 已关闭', async () => {
    const paths = spyPaths();
    for (const Page of [ChatPage, MemoryPage]) {
      const root = createRootRoute({ component: Page });
      const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1&view=list'] }) });
      render(
        <QueryClientProvider client={createQueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
      if (Page === MemoryPage) {
        await screen.findByRole('button', { name: /^档案/ }, { timeout: 3000 });
        expect(screen.getByRole('tab', { name: /^档案/ }).getAttribute('aria-selected')).toBe('true');
        for (const [name, off] of [['项目', '每日简报'], ['回顾', '屏幕感知']] as const) {
          fireEvent.click(screen.getByRole('tab', { name }));
          expect(within(await screen.findByRole('status', { name: off })).getByText('已关闭')).toBeTruthy();
        }
      } else await screen.findByRole('region', { name: '消息' }, { timeout: 3000 });
      // The reads a page starts on mount have gone out.
      await act(async () => new Promise((r) => setTimeout(r, 300)));
      cleanup();
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => OFF_READS.test(p))).toEqual([]);
  });

  it('switch characters without asking 派发任务与定时任务 for running tasks', async () => {
    const paths = spyPaths();
    expect(await readRunningTasks()).toEqual([]);
    expect(paths).toEqual([]);
  });
});

describe('settings › the plug-in bands', () => {
  const band = (id: string) => document.querySelector(`[data-row="plugins.${id}"]`) as HTMLElement;

  it('writes plugins.<id> and keeps running plug-in state unchanged until backend restarts', async () => {
    const save = vi.spyOn(getBridge().settings, 'save');
    await mount('&group=perm');
    await screen.findAllByRole('switch');
    const sw = within(band('daily_brief')).getByRole('switch', { name: '每日简报' });
    expect(getPlugins().daily_brief).toBe(false);
    await act(async () => fireEvent.click(sw));
    expect(save).toHaveBeenCalledWith({ 'plugins.daily_brief': true });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(await screen.findByRole('region', { name: '未应用的改动' })).toBeTruthy();
    expect(screen.getByText('正在重启后台服务以开启「每日简报」，通常需要几十秒')).toBeTruthy();
    expect(getPlugins().daily_brief).toBe(false);
    await act(async () => fireEvent.click(sw));
    expect(save).toHaveBeenLastCalledWith({ 'plugins.daily_brief': false });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(getPlugins().daily_brief).toBe(false);
  });
});
