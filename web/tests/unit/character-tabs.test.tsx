// 角色页的页签：外观 / 动作 各自一条页签条（外观 服装·分层·模组开关，动作 动作库·开关·表情·生成·动作编排，动作编排占满整页）；舞蹈库·视频动捕，视频动捕在视频动捕里；导入是列表旁的键，不是页签；选中的页记在 URL 的 `?pane=`；舞台在面板外，不随面板滚动。
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { CharacterPage } from '../../src/pages/character/Page';
import { navRoute, setNavRouter } from '../../src/shell/nav';
import { pluginsOn, pluginsReset } from './plugins';

async function mount(search = '&pane=motion') {
  const root = createRootRoute({ component: CharacterPage });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: [`/?still=1${search}`] }) });
  setNavRouter(router);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole('tablist', { name: '角色页签' });
  await screen.findByRole('tabpanel');
  return router;
}

const click = (el: Element) => act(async () => void fireEvent.click(el));
const tab = (name: string) => within(screen.getByRole('tablist', { name: '角色页签' })).getByRole('tab', { name });
// The game tab cell also carries its micro English (aria-hidden), so the tabs are read by id.
const tabs = () => within(screen.getByRole('tablist', { name: '角色页签' })).getAllByRole('tab').map((t) => t.getAttribute('data-tab'));
const panel = () => screen.getByRole('tabpanel');
const pane = (router: Awaited<ReturnType<typeof mount>>) => new URLSearchParams(router.state.location.searchStr).get('pane');

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
});
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('角色页 · MMD', () => {
  it('a jump to MMD lands on 角色 › MMD, and one to 视频动捕 on its tab', () => {
    expect(navRoute({ page: 'character', pane: 'mmd', sel: 'mmd_a' })).toMatch(/^\/character\?pane=mmd&sel=mmd_a/);
    expect(navRoute({ page: 'character', pane: 'mmd', view: 'mocap' })).toMatch(/^\/character\?pane=mmd&view=mocap/);
  });

  it('?pane=mmd draws the rail with 舞蹈 selected and the tabs 舞蹈库 · 视频动捕 over the shared library', async () => {
    const router = await mount('&pane=mmd');
    expect(tabs()).toEqual(['library', 'mocap']);
    expect(tab('舞蹈库').getAttribute('aria-selected')).toBe('true');
    expect(within(panel()).getByRole('region', { name: '舞蹈库' })).toBeTruthy();
    const rail = screen.getByRole('navigation', { name: '角色分区' });
    expect(within(rail).getByRole('button', { name: /舞蹈/ }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('group', { name: '桌面演出' })).toBeNull();
    await click(within(rail).getByRole('button', { name: /动作/ }));
    expect(pane(router)).toBe('motion');
    expect(tabs()).not.toContain('mocap');
  });

  it('视频动捕 holds the video capture; with its plug-in off it offers 去开启 and reads nothing', async () => {
    const read = vi.spyOn(window.agenticComplex!.services, 'read');
    await mount('&pane=mmd&view=mocap');
    expect(tab('视频动捕').getAttribute('aria-selected')).toBe('true');
    expect(await within(panel()).findByRole('button', { name: /前往开启/ })).toBeTruthy();
    expect(screen.queryByRole('group', { name: '桌面演出' })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    cleanup();
    pluginsOn('motion_capture');
    const up = { mode: 'url' as const, url: 'http://127.0.0.1:48840', ssh_host: '', start_script: '', command: [], cwd: '' };
    read.mockResolvedValue({ tts: up, tts_api: up, tts_openai: up, motion: up, mocap: up, llm: up });
    await mount('&pane=mmd');
    await click(tab('视频动捕'));
    expect(await within(panel()).findByRole('radiogroup', { name: '视频来源' })).toBeTruthy();
    for (const name of ['3D 手指', '表情与眼神', '二次元修正']) expect(within(panel()).getByRole('switch', { name })).toBeTruthy();
  });
});

describe('角色页 · 窄窗抽屉', () => {
  it('the lit rail cell closes and opens the panel drawer; another cell opens it on its own page', async () => {
    const router = await mount('&pane=motion');
    const op = () => document.querySelector('[data-view="operator"]')!;
    const cell = (name: RegExp) => within(screen.getByRole('navigation', { name: '角色分区' })).getByRole('button', { name });
    expect(op().hasAttribute('data-drawer')).toBe(false);
    await click(cell(/动作/));
    expect(op().getAttribute('data-drawer')).toBe('closed');
    expect(pane(router)).toBe('motion');
    await click(cell(/动作/));
    expect(op().hasAttribute('data-drawer')).toBe(false);
    await click(cell(/动作/));
    await click(cell(/外观/));
    expect(pane(router)).toBe('look');
    expect(op().hasAttribute('data-drawer')).toBe(false);
  });
});

describe('角色页 · 页签', () => {
  it('?pane=motion opens 动作库: the motion table and its 导入动作… key, and no 编排 or appearance controls', async () => {
    await mount();
    expect(tabs()).toEqual(['motion', 'switches', 'expression', 'generate', 'chain']);
    expect(tab('动作库').getAttribute('aria-selected')).toBe('true');
    expect(panel().getAttribute('aria-label')).toBe('动作库');
    expect(await within(panel()).findByRole('grid', { name: '全部动作' })).toBeTruthy();
    expect(within(panel()).queryByRole('region', { name: '编排' })).toBeNull();
    expect(screen.queryByRole('group', { name: '外观' })).toBeNull();
    expect(within(panel()).getByRole('button', { name: '导入动作…' })).toBeTruthy();
  });

  it('asks before 动作编排 drops unsaved motion switches, then opens it over the whole page', async () => {
    const router = await mount('&demo=ok&pane=motion');
    expect((await screen.findByText(/已修改/)).textContent).toContain('已修改 2 项');
    await click(tab('动作编排'));
    const ask = await screen.findByRole('dialog', { name: '放弃未保存的动作开关？' });
    expect(ask.textContent).toContain('打开动作编排将丢失这些更改');
    expect(pane(router)).toBe('motion');
    await click(within(ask).getByRole('button', { name: '放弃并前往' }));
    await waitFor(() => expect(pane(router)).toBe('chain'));
    expect(await screen.findByRole('group', { name: '动作图' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: '角色页签' })).toBeNull();
  });

  it('opens 动作编排 from its tab and writes the pane into the URL', async () => {
    const router = await mount();
    await click(tab('动作编排'));
    await waitFor(() => expect(pane(router)).toBe('chain'));
    expect(await screen.findByRole('region', { name: '动作编排' })).toBeTruthy();
    expect(screen.queryByRole('grid', { name: '全部动作' })).toBeNull();
  });

  it('switches content under 外观 and writes the pane into the URL', async () => {
    const router = await mount('&pane=look');
    expect(tabs()).toEqual(['look', 'show']);
    expect(tab('服装').getAttribute('aria-selected')).toBe('true');
    expect(within(panel()).getByRole('region', { name: '角色外观' })).toBeTruthy();
    expect(within(panel()).getByRole('group', { name: '外观' })).toBeTruthy();
    expect(within(panel()).queryByRole('slider', { name: '角色大小' })).toBeNull();
    expect(screen.queryByRole('grid', { name: '全部动作' })).toBeNull();

    await click(tab('分层'));
    expect(pane(router)).toBe('look');
    expect(within(panel()).getByRole('group', { name: '服装分层' })).toBeTruthy();
    expect(within(panel()).queryByRole('group', { name: '外观' })).toBeNull();

    await click(tab('服装'));
    await click(within(panel()).getByRole('button', { name: '导入外观…' }));
    await waitFor(() => expect(pane(router)).toBe('import'));
    // 导入 stays under 外观, the item it was opened from, and imports outfit mods only: 导入角色 is in 角色管理, 导入动作 under 动作.
    expect(tabs()).toEqual(['look', 'show']);
    expect(within(screen.getByRole('tablist', { name: '角色页签' })).queryAllByRole('tab', { selected: true })).toEqual([]);
    expect(within(panel()).getByRole('heading', { name: '导入外观模组' })).toBeTruthy();
    expect(within(panel()).getByRole('button', { name: '选择模组目录…' })).toBeTruthy();
    expect(within(panel()).queryByRole('button', { name: '导入角色' })).toBeNull();
    expect(within(panel()).queryByRole('button', { name: '导入动作' })).toBeNull();
    expect(within(panel()).queryByRole('group', { name: '外观' })).toBeNull();

    await click(tab('服装'));
    await waitFor(() => expect(pane(router)).toBe('look'));
    expect(within(panel()).getByRole('group', { name: '外观' })).toBeTruthy();
  });

  it('opens the pane the URL names', async () => {
    await mount('&pane=import');
    expect(within(panel()).getByRole('region', { name: '动作' })).toBeTruthy();
    expect(within(screen.getByRole('tablist', { name: '角色页签' })).queryAllByRole('tab', { selected: true })).toEqual([]);
  });

  it('keeps the stage outside the scrolling panel', async () => {
    await mount();
    const stage = document.querySelector('[data-character-preview] [data-preview-stage]');
    expect(stage).not.toBeNull();
    expect(panel().contains(stage)).toBe(false);
    expect(document.querySelector('[data-view="operator"]')).not.toBeNull();
  });
});
