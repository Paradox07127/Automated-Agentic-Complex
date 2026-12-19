// Plug-ins decide which ⌘K actions and settings rows a user can use; 开发者模式 decides which developer pages are listed.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import { createFakeBridge } from '../../src/bridge/fake';
import { PLUGINS } from '../../../protocol/plugins/plugins.generated.mts';
import { createQueryClient } from '../../src/data/queryClient';
import { readRunningTasks } from '../../src/pages/character/api';
import { ChatPage } from '../../src/pages/chat/Page';
import { MemoryPage } from '../../src/pages/memory/Page';
import { FeaturesPage } from '../../src/pages/features/Page';
import { SettingsPage } from '../../src/pages/settings/Page';
import { pageKeys } from '../../src/pages/settings/groups/Keys';
import { GROUP_IDS, groupOf, REGISTRY, rowShown } from '../../src/pages/settings/registry';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { setDevMode } from '../../src/shell/devMode';
import { DEFAULT_PLUGINS, getPlugins, pluginState } from '../../src/shell/plugins';
import { pageRoutes, visibleRoutes } from '../../src/shell/registry';
import { pluginsOn, pluginsReset } from './plugins';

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

const ids = (dev = false) => visibleRoutes(dev).map((r) => r.id);

describe('plug-in switches', () => {
  it('fill every plug-in from saved settings, a missing or odd value taking the manifest default', () => {
    expect(pluginState({})).toEqual(DEFAULT_PLUGINS);
    expect(DEFAULT_PLUGINS.light_ai).toBe(true);
    expect(Object.entries(DEFAULT_PLUGINS).filter(([, on]) => on).map(([id]) => id)).toEqual(['light_ai', 'voice', 'dance']);
    expect(pluginState({ 'plugins.daily_brief': true, 'plugins.screen_reading': 'yes' })).toEqual({ ...DEFAULT_PLUGINS, daily_brief: true });
  });
});

describe('pages a user is offered', () => {
  it('keep 每日简报 and 任务 with their plug-ins off and leave out the developer pages', () => {
    const shown = ids();
    for (const id of ['home', 'chat', 'memory', 'character', 'settings', 'overview', 'tasks']) expect(shown).toContain(id);
    expect(shown).not.toContain('diag');
  });

  it('bring the developer pages with 开发者模式', () => {
    expect(ids(true)).toContain('diag');
  });

  it('match web.pages of protocol/plugins/plugins.json', () => {
    const gates = (r: (typeof pageRoutes)[number]) => (r.plugin ? [r.plugin] : (r.pluginsAny ?? []));
    const owners = (id: string) => PLUGINS.filter((p) => (p.web.pages as readonly string[]).includes(id)).map((p) => p.id).sort();
    for (const p of PLUGINS) for (const id of p.web.pages as readonly string[]) expect(owners(id), id).toEqual([...gates(pageRoutes.find((r) => r.id === id)!)].sort());
    for (const r of pageRoutes) if (r.plugin) expect(PLUGINS.find((p) => p.id === r.plugin)!.web.pages, r.id).toContain(r.id);
  });

  it('turn 屏幕识读 and 重新检测内核 off in ⌘K while their plug-ins are off', () => {
    const items = (plugins = DEFAULT_PLUGINS) => paletteItems('', visibleRoutes(false), undefined, {}, {}, plugins);
    const kind = (plugins: typeof DEFAULT_PLUGINS, key: string) => items(plugins).find((i) => i.key === key)?.run.kind;
    expect(kind(DEFAULT_PLUGINS, 'look')).toBe('off');
    // 重新检测内核 asks /character/runtime, which either AI plug-in answers.
    expect(kind(DEFAULT_PLUGINS, 'recheck')).toBe('recheck');
    expect(kind({ ...DEFAULT_PLUGINS, light_ai: false }, 'recheck')).toBe('off');
    const all = Object.fromEntries(PLUGINS.map((p) => [p.id, true])) as typeof DEFAULT_PLUGINS;
    expect(kind(all, 'look')).toBe('desktop');
    expect(kind(all, 'recheck')).toBe('recheck');
    expect(items(all).map((i) => i.key)).toContain('page-overview');
  });
});

describe('settings rows of a plug-in', () => {
  it('match web.settings of protocol/plugins/plugins.json, each under the tab its row is on', () => {
    const off = Object.fromEntries(PLUGINS.map((x) => [x.id, false])) as typeof DEFAULT_PLUGINS;
    for (const p of PLUGINS) {
      for (const s of p.web.settings as readonly string[]) {
        // A whole group is no longer hidden: the plug-in's rows sit in its band inside that group.
        if (!s.includes('.')) {
          expect(GROUP_IDS, s).toContain(s);
          expect(REGISTRY.some((r) => r.group === s && r.plugin === p.id), s).toBe(true);
          continue;
        }
        const [tab, id] = [s.slice(0, s.indexOf('.')), s.slice(s.indexOf('.') + 1)];
        // 快捷键's fixed main-window keys come from the routes and the page, not from the registry.
        if (id.startsWith('hk_page_') || id === 'hk_new') {
          expect(tab, s).toBe('keys');
          if (id.startsWith('hk_page_')) expect(pageKeys().map(([page]) => `hk_page_${page}`), s).toContain(id);
          continue;
        }
        // A plug-in's own rows are set in its details on 功能, whichever tab plugins.json names.
        expect(groupOf(id), s).toBe('perm');
        expect(rowShown(id, off, true), s).toBe(false);
        expect(rowShown(id, { ...off, [p.id]: true }, true), s).toBe(true);
      }
    }
  });

  it('are not found by the settings search while the plug-in is off; its band switch is', async () => {
    // A result's name is its label, then its 「设置 › 组 › 分区」 or 「功能 › 分区」 path.
    const hits = (label: string) => screen.queryAllByRole('button', { name: new RegExp(`^${label}(设置|功能) › `) });
    await mount('');
    fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: '简报' } });
    // The band and the brief's own row share the name; only the band is offered while the plug-in is off.
    expect(hits('每日简报功能')).toHaveLength(1);
    expect(hits('启用每周简报')).toEqual([]);
    cleanup();
    // The page takes the switches from config.json, so the plug-in is saved on there too, in a bridge of this test's own.
    pluginsOn('daily_brief');
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    try {
      await window.agenticComplex.settings.save({ 'plugins.daily_brief': true });
      await mount('');
      fireEvent.change(await screen.findByRole('textbox', { name: '搜索设置' }), { target: { value: '简报' } });
      expect(hits('启用每周简报')).toHaveLength(1);
    } finally {
      delete window.agenticComplex;
    }
  });

  it('leave 隐私与数据 with the outbound plate and the redaction switch, the folded bands on 功能, and hide no group', async () => {
    await mount('&group=privacy');
    expect(await screen.findByRole('switch', { name: '发送前脱敏敏感信息' })).toBeTruthy();
    for (const gone of ['允许读取窗口文本', '屏幕识读时附带截图']) expect(screen.queryByRole('switch', { name: gone })).toBeNull();
    expect(document.querySelector('[data-row="out"]')).not.toBeNull();
    // 键鼠计数 is the only reading left here: the coarse beat reads it with screen awareness off.
    const rows = [...document.querySelectorAll('[data-row]:not([data-row^="plugins."])')].filter((r) => r.querySelector('[role="switch"]'));
    expect(rows.map((r) => r.getAttribute('data-row'))).toEqual(['keys', 'mask']);
    const nav = screen.getByRole('tablist', { name: '设置分组' });
    expect(within(nav).getAllByRole('tab').map((t) => t.getAttribute('title'))).toEqual(['通用', '角色与桌面', '画面', 'AI 引擎', '隐私与数据', '快捷键', '关于']);
    cleanup();
    // 功能's list holds no rows: a card's rows are in its details on the canvas.
    await mount('&group=perm');
    await screen.findByRole('switch', { name: '屏幕感知' });
    expect(document.querySelector('[data-row="wintext"]')).toBeNull();
  });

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

  it('show the 实时桌面协作 switch on 功能 without 开发者模式', async () => {
    await mount('&group=perm');
    expect(await screen.findByRole('switch', { name: '实时桌面协作' })).toBeTruthy();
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
  const OFF_READS = /^\/(agent\/(tasks|runs|interactions)|tasks|schedules|observation|memory\/tasks)(\/|$)/;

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

  it('give plug-ins a band with a switch each on 功能; AI has its one 「AI 对话」 switch instead, which AI 引擎 only reports', async () => {
    await mount('&group=perm');
    await screen.findByRole('switch', { name: 'AI 对话' });
    const shown = [...document.querySelectorAll('[data-row^="plugins."]')];
    expect(shown.map((b) => within(b as HTMLElement).getByRole('switch').getAttribute('aria-label'))).toEqual([
      'AI 对话', '语音', '屏幕感知', '屏幕识读', '智能体会话', '每日简报', '派发任务与定时任务', '电脑操作', '实时桌面协作', '外部智能体接入', '和角色打牌', '动作生成', '视频动捕', '舞蹈',
    ]);
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label')).filter((n) => ['对话与语音', '角色能看到的', '角色能做的', '创作'].includes(n!))).toEqual([
      '对话与语音', '角色能看到的', '角色能做的', '创作',
    ]);
    cleanup();
    await mount('&group=kernel');
    await waitFor(() => expect(document.querySelector('[data-row="aiState"]')).not.toBeNull());
    expect(document.querySelectorAll('[data-row^="plugins."]')).toHaveLength(0);
    cleanup();
    // A card tags every permission it needs: a granted one with ✓, a missing one leading to its row.
    const perms = getBridge().permissions;
    vi.spyOn(perms, 'status').mockResolvedValue({ ...(await perms.status()), accessibility: 'denied' });
    await mount('&group=perm');
    await screen.findAllByRole('switch');
    expect(await within(band('screen_awareness')).findByRole('button', { name: '辅助功能 · 未授权' })).toBeTruthy();
    expect(within(band('screen_awareness')).getByText('屏幕录制').dataset.tone).toBe('ok');
    expect(within(band('daily_brief')).queryByText(/辅助功能|屏幕录制/)).toBeNull();
  });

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
    expect(screen.getByText(/项在后台服务重启后生效/)).toBeTruthy();
    expect(getPlugins().daily_brief).toBe(false);
    await act(async () => fireEvent.click(sw));
    expect(save).toHaveBeenLastCalledWith({ 'plugins.daily_brief': false });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(getPlugins().daily_brief).toBe(false);
  });
});
